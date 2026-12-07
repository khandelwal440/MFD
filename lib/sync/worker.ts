import { newId } from "../db/client";
import { applySync, finishSyncJob, insertSyncJob, lastJob, listVerifiedAccounts } from "../db/repo";
import type { HoldingSnapshot, InvestorAccount, SchemeCategory, SipMandate, SyncJob, Transaction, TxnStatus, TxnType } from "../db/types";
import { getProvider } from "../providers/registry";
import { toProviderError, type ProviderError } from "../providers/errors";
import { audit } from "../audit";

export { lastJob };

const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 150;
const AUTO_REFRESH_MS = 15 * 60 * 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Retries transient failures only, with bounded exponential backoff + jitter.
async function withRetry<T>(fn: () => Promise<T>, onAttempt: () => void): Promise<T> {
  let last: ProviderError | null = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    onAttempt();
    try {
      return await fn();
    } catch (e) {
      last = toProviderError(e);
      if (!last.transient || attempt === MAX_ATTEMPTS - 1) throw last;
      await sleep(BASE_DELAY_MS * 2 ** attempt + Math.random() * BASE_DELAY_MS);
    }
  }
  throw last;
}

export function maskFolio(folio: string): string {
  return `XXXXXX${folio.slice(-4)}`;
}

const CATEGORY: Record<string, SchemeCategory> = { Equity: "Equity", Debt: "Debt", Hybrid: "Hybrid", Index: "Index" };
const TXN_TYPES: TxnType[] = ["PURCHASE", "SIP", "REDEMPTION", "SWITCH_IN", "SWITCH_OUT"];
const TXN_STATUSES: TxnStatus[] = ["SUCCESS", "PENDING", "FAILED", "REJECTED"];

// In-flight syncs per account, so concurrent requests share one provider call.
// (Per process; with several instances, move syncs to a single worker/queue.)
const g = globalThis as unknown as { __mfpInflight?: Map<string, Promise<SyncJob>> };
const inflight = (g.__mfpInflight ??= new Map());

export function syncAccount(account: InvestorAccount): Promise<SyncJob> {
  const existing = inflight.get(account.id);
  if (existing) return existing;
  const p = runSync(account).finally(() => inflight.delete(account.id));
  inflight.set(account.id, p);
  return p;
}

async function runSync(account: InvestorAccount): Promise<SyncJob> {
  const provider = getProvider(account.provider);
  const job: SyncJob = {
    id: newId(),
    provider: account.provider,
    accountId: account.id,
    jobType: "full_refresh",
    startedAt: new Date().toISOString(),
    completedAt: null,
    status: "running",
    errorCode: null,
    recordCount: 0,
    attempts: 0,
  };
  await insertSyncJob(job);
  const bump = () => void job.attempts++;

  try {
    const portfolio = await withRetry(() => provider.getPortfolio(account.providerInvestorRef), bump);
    const rawTxns: Awaited<ReturnType<typeof provider.getTransactions>>["items"] = [];
    let cursor: string | undefined;
    do {
      const page = await withRetry(
        () => provider.getTransactions(account.providerInvestorRef, "2000-01-01", new Date().toISOString().slice(0, 10), cursor),
        bump,
      );
      rawTxns.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const rawSips = provider.getSipDetails ? await withRetry(() => provider.getSipDetails!(account.providerInvestorRef), bump) : [];

    const holdings: HoldingSnapshot[] = portfolio.holdings.map((h) => ({
      id: newId(),
      accountId: account.id,
      schemeRef: h.schemeCode,
      schemeName: h.schemeName,
      category: CATEGORY[h.assetClass] ?? "Equity",
      folioRef: maskFolio(h.folioNumber),
      units: h.units,
      nav: h.nav,
      navDate: h.navDate,
      // Prefer the provider-reported value; otherwise units x NAV.
      value: h.marketValue ?? Math.round(h.units * h.nav * 100) / 100,
      asOf: portfolio.asOf,
      sourceRef: `${account.provider}:${portfolio.asOf}`,
    }));

    const txns: Transaction[] = [];
    for (const t of rawTxns) {
      const type = TXN_TYPES.find((x) => x === t.txnType);
      if (!type) continue;
      txns.push({
        id: newId(),
        accountId: account.id,
        providerTxnRef: t.txnRef,
        schemeRef: t.schemeCode,
        schemeName: t.schemeName,
        type,
        amount: t.amount,
        units: t.units,
        nav: t.nav,
        status: TXN_STATUSES.find((x) => x === t.status) ?? "PENDING",
        transactionDate: t.txnDate,
        updatedAt: t.lastUpdated,
      });
    }

    const sips: SipMandate[] = rawSips.map((s) => ({
      id: newId(),
      accountId: account.id,
      providerMandateRef: s.mandateRef,
      schemeRef: s.schemeCode,
      schemeName: s.schemeName,
      amount: s.amount,
      frequency: s.frequency === "QUARTERLY" ? "QUARTERLY" : "MONTHLY",
      nextDueDate: s.nextDueDate,
      status: s.status === "PAUSED" ? "PAUSED" : s.status === "CANCELLED" ? "CANCELLED" : "ACTIVE",
      lastInstallmentStatus: TXN_STATUSES.find((x) => x === s.lastInstallmentStatus) ?? null,
    }));

    await applySync(account.id, holdings, txns, sips);
    job.status = "success";
    job.recordCount = holdings.length + txns.length + sips.length;
  } catch (e) {
    const err = toProviderError(e);
    job.status = "failed";
    job.errorCode = err.code;
    console.warn(`[sync] ${account.provider} account ${account.id} failed: ${err.code}`);
  } finally {
    job.completedAt = new Date().toISOString();
    await finishSyncJob(job);
    await audit({ actorType: "system", actorId: null, action: "sync.full_refresh", targetType: "investor_account", targetId: account.id, outcome: job.status === "success" ? "success" : "failure" });
  }
  return job;
}

// Called on read: first-ever load waits for a sync; afterwards data older
// than AUTO_REFRESH_MS is refreshed in the background (stale-while-revalidate).
export async function ensureFresh(accounts: InvestorAccount[]) {
  await Promise.all(
    accounts.map(async (a) => {
      const ok = await lastJob(a.id, "success");
      if (!ok) {
        const any = await lastJob(a.id);
        // Don't hammer a failing provider on every page view.
        if (!any || Date.now() - Date.parse(any.completedAt ?? any.startedAt) > 60_000) await syncAccount(a);
        return;
      }
      if (Date.now() - Date.parse(ok.completedAt!) > AUTO_REFRESH_MS) void syncAccount(a).catch(() => {});
    }),
  );
}

export async function syncAll(): Promise<SyncJob[]> {
  return Promise.all((await listVerifiedAccounts()).map(syncAccount));
}
