import { newId } from "../db/client";
import { getAccount, getUser, linkInvestorAccount, resolveLinkingRequests, revokeInvestorAccount } from "../db/repo";
import type { InvestorAccount, ProviderId, SyncJob } from "../db/types";
import { getProvider, listProviders } from "../providers/registry";
import { toProviderError } from "../providers/errors";
import { syncAccount } from "../sync/worker";
import { audit } from "../audit";

// Admin-only: connects a verified investor login to the investor's record at a
// fund registrar/exchange. Only an admin can do this, after confirming the
// investor's identity (PAN, folios) outside the portal.

export type LinkResult =
  | { ok: true; account: InvestorAccount; sync: Pick<SyncJob, "status" | "errorCode" | "recordCount">; resolvedRequests: number }
  | { ok: false; code: string; message: string };

const REF = /^[A-Z0-9][A-Z0-9-]{2,39}$/;

export async function linkFolio(adminId: string, input: { userId: unknown; provider: unknown; providerRef: unknown }): Promise<LinkResult> {
  const fail = async (code: string, message: string): Promise<LinkResult> => {
    await audit({ actorType: "admin", actorId: adminId, action: "admin.account.link", targetType: "user", targetId: typeof input.userId === "string" ? input.userId : null, outcome: "denied" });
    return { ok: false, code, message };
  };

  if (typeof input.userId !== "string" || !/^[0-9a-f-]{36}$/i.test(input.userId)) return fail("INVALID", "Choose an investor.");
  const provider = listProviders().find((p) => p.id === input.provider);
  if (!provider) return fail("INVALID", "Choose a provider.");
  if (!provider.enabled) return fail("NOT_APPROVED", `${provider.label} isn't connected yet (awaiting API approval).`);
  const ref = typeof input.providerRef === "string" ? input.providerRef.trim().toUpperCase() : "";
  if (!REF.test(ref)) return fail("INVALID", "Enter the investor reference exactly as the provider shows it (letters, numbers and dashes).");

  const user = await getUser(input.userId);
  if (!user || user.role !== "investor") return fail("INVALID", "That login isn't an investor.");
  if (user.status !== "active") return fail("NOT_VERIFIED", "This investor hasn't verified their email yet. Ask them to finish signing up first.");

  // Confirm the record exists at the provider before granting access to it.
  try {
    await getProvider(provider.id as ProviderId).getPortfolio(ref);
  } catch (e) {
    const pe = toProviderError(e);
    if (pe.code === "DATA_NOT_FOUND") return fail("NOT_FOUND", `${provider.label} has no investor with reference ${ref}.`);
    return fail(pe.code, `Couldn't check ${ref} with ${provider.label} right now (${pe.code}). Try again shortly.`);
  }

  const r = await linkInvestorAccount({ id: newId(), userId: user.id, provider: provider.id as ProviderId, providerInvestorRef: ref });
  if (!r.ok) {
    return fail(
      r.reason,
      r.reason === "ALREADY_LINKED" ? `${ref} is already linked to this investor.` : `${ref} is already linked to a different login. Unlink it there first.`,
    );
  }

  const resolvedRequests = await resolveLinkingRequests(user.id);
  await audit({ actorType: "admin", actorId: adminId, action: "admin.account.link", targetType: "investor_account", targetId: r.account.id, outcome: "success" });
  const job = await syncAccount(r.account);
  return { ok: true, account: r.account, sync: { status: job.status, errorCode: job.errorCode, recordCount: job.recordCount }, resolvedRequests };
}

export async function unlinkFolio(adminId: string, accountId: unknown): Promise<{ ok: true } | { ok: false; message: string }> {
  if (typeof accountId !== "string" || !/^[0-9a-f-]{36}$/i.test(accountId)) return { ok: false, message: "Choose a linked account." };
  const account = await getAccount(accountId);
  if (!account || !(await revokeInvestorAccount(accountId))) return { ok: false, message: "That account isn't linked." };
  await audit({ actorType: "admin", actorId: adminId, action: "admin.account.unlink", targetType: "investor_account", targetId: accountId, outcome: "success" });
  return { ok: true };
}
