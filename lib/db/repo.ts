import { randomUUID } from "node:crypto";
import { getDb, type Queryable } from "./client";
import type {
  AuditEvent,
  ContactLead,
  HoldingSnapshot,
  InvestorAccount,
  PendingLogin,
  Session,
  SipMandate,
  SupportCase,
  SyncJob,
  Transaction,
  User,
} from "./types";

// All SQL lives here. Every function takes ids from trusted server code
// (the session), never directly from a request.

type Row = Record<string, unknown>;

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v));

async function q<T = Row>(text: string, params?: unknown[]): Promise<T[]> {
  return (await getDb()).query<T>(text, params);
}

// ---------- users & accounts ----------

const toUser = (r: Row): User => ({
  id: r.id as string,
  loginSubject: r.login_subject as string,
  displayName: r.display_name as string,
  role: r.role as User["role"],
  passwordHash: r.password_hash as string,
  status: r.status as User["status"],
  mobile: (r.mobile as string | null) ?? null,
  createdAt: iso(r.created_at),
});

export const CONSENT_POLICY_VERSION = "2026-10";
const SIGNUP_CONSENTS = [
  { purpose: "portfolio_display", scope: "holdings,transactions,sips" },
  { purpose: "ai_assistant", scope: "portfolio_summary,holdings,transactions,sips" },
] as const;

// Creates an unverified investor, or refreshes the details of one that never
// finished verifying. Returns null if the email already belongs to a real account.
export async function upsertPendingInvestor(u: {
  id: string;
  email: string;
  displayName: string;
  mobile: string;
  passwordHash: string;
}): Promise<{ userId: string } | null> {
  try {
    return await (await getDb()).tx(async (t) => {
      const [existing] = await t.query<{ id: string; status: string }>(
        `SELECT id, status FROM users WHERE lower(login_subject) = lower($1) FOR UPDATE`,
        [u.email],
      );
      if (existing && existing.status !== "pending_verification") return null;
      let userId = u.id;
      if (existing) {
        userId = existing.id;
        await t.query(`UPDATE users SET display_name = $2, mobile = $3, password_hash = $4 WHERE id = $1`, [
          userId,
          u.displayName,
          u.mobile,
          u.passwordHash,
        ]);
        await t.query(`DELETE FROM consents WHERE user_id = $1`, [userId]);
      } else {
        await t.query(
          `INSERT INTO users (id, login_subject, display_name, role, password_hash, status, mobile)
           VALUES ($1, $2, $3, 'investor', $4, 'pending_verification', $5)`,
          [userId, u.email, u.displayName, u.passwordHash, u.mobile],
        );
      }
      // The signup form requires agreeing to these before the account is created.
      for (const c of SIGNUP_CONSENTS) {
        await t.query(
          `INSERT INTO consents (id, user_id, purpose, scope, policy_version, granted_at) VALUES ($1, $2, $3, $4, $5, now())`,
          [randomUUID(), userId, c.purpose, c.scope, CONSENT_POLICY_VERSION],
        );
      }
      return { userId };
    });
  } catch (e) {
    if ((e as { code?: string }).code === "23505") return null; // same email signed up concurrently
    throw e;
  }
}

// Marks the email as verified once the emailed code has been entered.
export async function activatePendingUser(id: string): Promise<boolean> {
  const rows = await q(
    `UPDATE users SET status = 'active', email_verified_at = now() WHERE id = $1 AND status = 'pending_verification' RETURNING id`,
    [id],
  );
  return rows.length > 0;
}

export async function findUserByLogin(loginSubject: string): Promise<User | null> {
  const [r] = await q(`SELECT * FROM users WHERE lower(login_subject) = lower($1)`, [loginSubject.trim()]);
  return r ? toUser(r) : null;
}

export async function getUser(id: string): Promise<User | null> {
  const [r] = await q(`SELECT * FROM users WHERE id = $1`, [id]);
  return r ? toUser(r) : null;
}

export async function listUserNames(): Promise<Map<string, string>> {
  const rows = await q<{ id: string; display_name: string }>(`SELECT id, display_name FROM users`);
  return new Map(rows.map((r) => [r.id, r.display_name]));
}

const toAccount = (r: Row): InvestorAccount => ({
  id: r.id as string,
  userId: r.user_id as string,
  provider: r.provider as InvestorAccount["provider"],
  providerInvestorRef: r.provider_investor_ref as string,
  verifiedAt: isoOrNull(r.verified_at),
  status: r.status as InvestorAccount["status"],
});

export async function listVerifiedAccounts(userId?: string): Promise<InvestorAccount[]> {
  const rows = userId
    ? await q(`SELECT * FROM investor_accounts WHERE user_id = $1 AND status = 'verified' ORDER BY id`, [userId])
    : await q(`SELECT * FROM investor_accounts WHERE status = 'verified' ORDER BY id`);
  return rows.map(toAccount);
}

export async function listAllAccounts(): Promise<InvestorAccount[]> {
  return (await q(`SELECT * FROM investor_accounts ORDER BY id`)).map(toAccount);
}

export async function getAccount(id: string): Promise<InvestorAccount | null> {
  const [r] = await q(`SELECT * FROM investor_accounts WHERE id = $1`, [id]);
  return r ? toAccount(r) : null;
}

export interface AdminInvestorRow {
  id: string;
  displayName: string;
  email: string;
  mobile: string | null;
  status: User["status"];
  createdAt: string;
  accounts: InvestorAccount[];
  openLinkRequests: number;
}

// Every investor login with its folio links, newest first. Admin-only view.
export async function listInvestorsForAdmin(): Promise<AdminInvestorRow[]> {
  const [users, accounts, requests] = await Promise.all([
    q(`SELECT id, display_name, login_subject, mobile, status, created_at FROM users WHERE role = 'investor' ORDER BY created_at DESC`),
    q(`SELECT * FROM investor_accounts ORDER BY provider, provider_investor_ref`),
    q<{ user_id: string; n: number }>(
      `SELECT user_id, count(*)::int AS n FROM support_cases WHERE category = 'account_linking' AND status <> 'resolved' GROUP BY user_id`,
    ),
  ]);
  const byUser = new Map<string, InvestorAccount[]>();
  for (const a of accounts.map(toAccount)) byUser.set(a.userId, [...(byUser.get(a.userId) ?? []), a]);
  const reqs = new Map(requests.map((r) => [r.user_id, r.n]));
  return users.map((r) => ({
    id: r.id as string,
    displayName: r.display_name as string,
    email: r.login_subject as string,
    mobile: (r.mobile as string | null) ?? null,
    status: r.status as User["status"],
    createdAt: iso(r.created_at),
    accounts: byUser.get(r.id as string) ?? [],
    openLinkRequests: reqs.get(r.id as string) ?? 0,
  }));
}

// Links a provider investor record to a login. A record can belong to only one
// login; re-linking one this login previously had revoked restores it.
export async function linkInvestorAccount(a: {
  id: string;
  userId: string;
  provider: InvestorAccount["provider"];
  providerInvestorRef: string;
}): Promise<{ ok: true; account: InvestorAccount } | { ok: false; reason: "LINKED_ELSEWHERE" | "ALREADY_LINKED" }> {
  return (await getDb()).tx(async (t) => {
    const [existing] = await t.query<Row>(`SELECT * FROM investor_accounts WHERE provider = $1 AND provider_investor_ref = $2 FOR UPDATE`, [
      a.provider,
      a.providerInvestorRef,
    ]);
    if (existing) {
      if (existing.user_id !== a.userId) return { ok: false, reason: "LINKED_ELSEWHERE" } as const;
      if (existing.status === "verified") return { ok: false, reason: "ALREADY_LINKED" } as const;
      const [r] = await t.query<Row>(`UPDATE investor_accounts SET status = 'verified', verified_at = now() WHERE id = $1 RETURNING *`, [existing.id]);
      return { ok: true, account: toAccount(r) } as const;
    }
    const [r] = await t.query<Row>(
      `INSERT INTO investor_accounts (id, user_id, provider, provider_investor_ref, verified_at, status)
       VALUES ($1, $2, $3, $4, now(), 'verified') RETURNING *`,
      [a.id, a.userId, a.provider, a.providerInvestorRef],
    );
    return { ok: true, account: toAccount(r) } as const;
  });
}

// Removes portal access to a provider record; synced data stays for audit.
export async function revokeInvestorAccount(id: string): Promise<boolean> {
  const rows = await q(`UPDATE investor_accounts SET status = 'revoked' WHERE id = $1 AND status <> 'revoked' RETURNING id`, [id]);
  return rows.length > 0;
}

export async function resolveLinkingRequests(userId: string): Promise<number> {
  const rows = await q(
    `UPDATE support_cases SET status = 'resolved' WHERE user_id = $1 AND category = 'account_linking' AND status <> 'resolved' RETURNING id`,
    [userId],
  );
  return rows.length;
}

export async function hasActiveConsent(userId: string, purpose: string): Promise<boolean> {
  const rows = await q(`SELECT 1 FROM consents WHERE user_id = $1 AND purpose = $2 AND withdrawn_at IS NULL LIMIT 1`, [userId, purpose]);
  return rows.length > 0;
}

// ---------- sessions & login ----------

const toSession = (r: Row): Session => ({
  id: r.id as string,
  userId: r.user_id as string,
  createdAt: iso(r.created_at),
  lastSeenAt: iso(r.last_seen_at),
  revokedAt: isoOrNull(r.revoked_at),
});

export async function createSession(id: string, userId: string) {
  await q(`INSERT INTO sessions (id, user_id) VALUES ($1, $2)`, [id, userId]);
}

export async function getSession(id: string): Promise<Session | null> {
  const [r] = await q(`SELECT * FROM sessions WHERE id = $1`, [id]);
  return r ? toSession(r) : null;
}

export async function touchSession(id: string) {
  await q(`UPDATE sessions SET last_seen_at = now() WHERE id = $1`, [id]);
}

export async function revokeSession(id: string) {
  await q(`UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [id]);
  await q(`DELETE FROM conversations WHERE session_id = $1`, [id]);
}

export async function replacePendingLogin(p: { id: string; userId: string; otpHash: string; expiresAt: Date }) {
  await (await getDb()).tx(async (t) => {
    await t.query(`DELETE FROM pending_logins WHERE user_id = $1 OR expires_at < now()`, [p.userId]);
    await t.query(`INSERT INTO pending_logins (id, user_id, otp_hash, expires_at) VALUES ($1, $2, $3, $4)`, [p.id, p.userId, p.otpHash, p.expiresAt]);
  });
}

// Counts the attempt and returns the login only if it's still usable.
export async function claimPendingLoginAttempt(id: string, maxAttempts: number): Promise<PendingLogin | null> {
  const [r] = await q(
    `UPDATE pending_logins SET attempts = attempts + 1
     WHERE id = $1 AND expires_at > now() AND attempts < $2
     RETURNING *`,
    [id, maxAttempts],
  );
  if (!r) return null;
  return { id: r.id as string, userId: r.user_id as string, otpHash: r.otp_hash as string, expiresAt: iso(r.expires_at), attempts: r.attempts as number };
}

export async function deletePendingLogin(id: string) {
  await q(`DELETE FROM pending_logins WHERE id = $1`, [id]);
}

// ---------- audit ----------

export async function insertAudit(e: AuditEvent) {
  await q(
    `INSERT INTO audit_events (id, actor_type, actor_id, action, target_type, target_id, timestamp, outcome, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [e.id, e.actorType, e.actorId, e.action, e.targetType, e.targetId, e.timestamp, e.outcome, e.requestId],
  );
}

export async function listAudit(limit: number): Promise<AuditEvent[]> {
  const rows = await q(`SELECT * FROM audit_events ORDER BY timestamp DESC LIMIT $1`, [limit]);
  return rows.map((r) => ({
    id: r.id as string,
    actorType: r.actor_type as AuditEvent["actorType"],
    actorId: (r.actor_id as string) ?? null,
    action: r.action as string,
    targetType: (r.target_type as string) ?? null,
    targetId: (r.target_id as string) ?? null,
    timestamp: iso(r.timestamp),
    outcome: r.outcome as AuditEvent["outcome"],
    requestId: r.request_id as string,
  }));
}

// ---------- sync jobs ----------

const toJob = (r: Row): SyncJob => ({
  id: r.id as string,
  provider: r.provider as SyncJob["provider"],
  accountId: r.account_id as string,
  jobType: r.job_type as SyncJob["jobType"],
  startedAt: iso(r.started_at),
  completedAt: isoOrNull(r.completed_at),
  status: r.status as SyncJob["status"],
  errorCode: (r.error_code as string) ?? null,
  recordCount: r.record_count as number,
  attempts: r.attempts as number,
});

export async function insertSyncJob(j: SyncJob) {
  await q(`INSERT INTO sync_jobs (id, provider, account_id, job_type, started_at, status) VALUES ($1, $2, $3, $4, $5, $6)`, [
    j.id,
    j.provider,
    j.accountId,
    j.jobType,
    j.startedAt,
    j.status,
  ]);
}

export async function finishSyncJob(j: SyncJob) {
  await q(`UPDATE sync_jobs SET completed_at = $2, status = $3, error_code = $4, record_count = $5, attempts = $6 WHERE id = $1`, [
    j.id,
    j.completedAt,
    j.status,
    j.errorCode,
    j.recordCount,
    j.attempts,
  ]);
}

export async function lastJob(accountId: string, status?: SyncJob["status"]): Promise<SyncJob | null> {
  const rows = status
    ? await q(`SELECT * FROM sync_jobs WHERE account_id = $1 AND status = $2 ORDER BY started_at DESC LIMIT 1`, [accountId, status])
    : await q(`SELECT * FROM sync_jobs WHERE account_id = $1 ORDER BY started_at DESC LIMIT 1`, [accountId]);
  return rows[0] ? toJob(rows[0]) : null;
}

export async function listSyncJobs(limit: number): Promise<SyncJob[]> {
  return (await q(`SELECT * FROM sync_jobs ORDER BY started_at DESC LIMIT $1`, [limit])).map(toJob);
}

export async function countFailedSyncsSince(since: Date): Promise<number> {
  const [r] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM sync_jobs WHERE status = 'failed' AND started_at > $1`, [since]);
  return r.n;
}

// Writes one account's synced data in a single transaction so readers never
// see a half-applied sync.
export async function applySync(accountId: string, holdings: HoldingSnapshot[], txns: Transaction[], sips: SipMandate[]) {
  // Each table is written with one statement: rows travel as a JSON array and
  // are expanded server-side, which is far faster than a round trip per row.
  await (await getDb()).tx(async (t: Queryable) => {
    await t.query(`DELETE FROM holdings_snapshots WHERE account_id = $1`, [accountId]);
    if (holdings.length) {
      await t.query(
        `INSERT INTO holdings_snapshots (id, account_id, scheme_ref, scheme_name, category, folio_ref, units, nav, nav_date, value, as_of, source_ref)
         SELECT id, "accountId", "schemeRef", "schemeName", category, "folioRef", units, nav, "navDate", value, "asOf", "sourceRef"
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, "accountId" uuid, "schemeRef" text, "schemeName" text, category text, "folioRef" text,
           units numeric, nav numeric, "navDate" date, value numeric, "asOf" timestamptz, "sourceRef" text)`,
        [JSON.stringify(holdings)],
      );
    }
    // Idempotent: provider transaction/mandate refs are the dedupe keys.
    if (txns.length) {
      await t.query(
        `INSERT INTO transactions (id, account_id, provider_txn_ref, scheme_ref, scheme_name, type, amount, units, nav, status, transaction_date, updated_at)
         SELECT id, "accountId", "providerTxnRef", "schemeRef", "schemeName", type, amount, units, nav, status, "transactionDate", "updatedAt"
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, "accountId" uuid, "providerTxnRef" text, "schemeRef" text, "schemeName" text, type text,
           amount numeric, units numeric, nav numeric, status text, "transactionDate" date, "updatedAt" timestamptz)
         ON CONFLICT (account_id, provider_txn_ref) DO UPDATE SET
           scheme_ref = EXCLUDED.scheme_ref, scheme_name = EXCLUDED.scheme_name, type = EXCLUDED.type, amount = EXCLUDED.amount,
           units = EXCLUDED.units, nav = EXCLUDED.nav, status = EXCLUDED.status, transaction_date = EXCLUDED.transaction_date,
           updated_at = EXCLUDED.updated_at`,
        [JSON.stringify(txns)],
      );
    }
    if (sips.length) {
      await t.query(
        `INSERT INTO sip_mandates (id, account_id, provider_mandate_ref, scheme_ref, scheme_name, amount, frequency, next_due_date, status, last_installment_status)
         SELECT id, "accountId", "providerMandateRef", "schemeRef", "schemeName", amount, frequency, "nextDueDate", status, "lastInstallmentStatus"
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, "accountId" uuid, "providerMandateRef" text, "schemeRef" text, "schemeName" text,
           amount numeric, frequency text, "nextDueDate" date, status text, "lastInstallmentStatus" text)
         ON CONFLICT (account_id, provider_mandate_ref) DO UPDATE SET
           scheme_ref = EXCLUDED.scheme_ref, scheme_name = EXCLUDED.scheme_name, amount = EXCLUDED.amount, frequency = EXCLUDED.frequency,
           next_due_date = EXCLUDED.next_due_date, status = EXCLUDED.status, last_installment_status = EXCLUDED.last_installment_status`,
        [JSON.stringify(sips)],
      );
    }
  });
}

// ---------- portfolio reads ----------

export async function listHoldings(accountIds: string[]): Promise<HoldingSnapshot[]> {
  if (!accountIds.length) return [];
  const rows = await q(`SELECT * FROM holdings_snapshots WHERE account_id = ANY($1::uuid[])`, [accountIds]);
  return rows.map((r) => ({
    id: r.id as string,
    accountId: r.account_id as string,
    schemeRef: r.scheme_ref as string,
    schemeName: r.scheme_name as string,
    category: r.category as HoldingSnapshot["category"],
    folioRef: r.folio_ref as string,
    units: r.units as number,
    nav: r.nav as number,
    navDate: r.nav_date as string,
    value: r.value as number,
    asOf: iso(r.as_of),
    sourceRef: r.source_ref as string,
  }));
}

export async function listTransactions(accountIds: string[]): Promise<Transaction[]> {
  if (!accountIds.length) return [];
  const rows = await q(`SELECT * FROM transactions WHERE account_id = ANY($1::uuid[]) ORDER BY transaction_date DESC, provider_txn_ref`, [accountIds]);
  return rows.map((r) => ({
    id: r.id as string,
    accountId: r.account_id as string,
    providerTxnRef: r.provider_txn_ref as string,
    schemeRef: r.scheme_ref as string,
    schemeName: r.scheme_name as string,
    type: r.type as Transaction["type"],
    amount: r.amount as number,
    units: r.units as number,
    nav: r.nav as number,
    status: r.status as Transaction["status"],
    transactionDate: r.transaction_date as string,
    updatedAt: iso(r.updated_at),
  }));
}

export async function listSips(accountIds: string[]): Promise<SipMandate[]> {
  if (!accountIds.length) return [];
  const rows = await q(`SELECT * FROM sip_mandates WHERE account_id = ANY($1::uuid[]) ORDER BY provider_mandate_ref`, [accountIds]);
  return rows.map((r) => ({
    id: r.id as string,
    accountId: r.account_id as string,
    providerMandateRef: r.provider_mandate_ref as string,
    schemeRef: r.scheme_ref as string,
    schemeName: r.scheme_name as string,
    amount: r.amount as number,
    frequency: r.frequency as SipMandate["frequency"],
    nextDueDate: (r.next_due_date as string) ?? null,
    status: r.status as SipMandate["status"],
    lastInstallmentStatus: (r.last_installment_status as SipMandate["lastInstallmentStatus"]) ?? null,
  }));
}

// ---------- support & leads ----------

const toCase = (r: Row): SupportCase => ({
  id: r.id as string,
  reference: r.reference as string,
  userId: r.user_id as string,
  category: r.category as SupportCase["category"],
  description: r.description as string,
  status: r.status as SupportCase["status"],
  assignedTo: (r.assigned_to as string) ?? null,
  createdAt: iso(r.created_at),
  source: r.source as SupportCase["source"],
});

export async function insertSupportCase(c: SupportCase) {
  await q(
    `INSERT INTO support_cases (id, reference, user_id, category, description, status, assigned_to, source, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [c.id, c.reference, c.userId, c.category, c.description, c.status, c.assignedTo, c.source, c.createdAt],
  );
}

export async function listSupportCases(userId?: string): Promise<SupportCase[]> {
  const rows = userId
    ? await q(`SELECT * FROM support_cases WHERE user_id = $1 ORDER BY created_at DESC`, [userId])
    : await q(`SELECT * FROM support_cases ORDER BY created_at DESC LIMIT 200`);
  return rows.map(toCase);
}

export async function insertLead(l: ContactLead) {
  await q(`INSERT INTO contact_leads (id, name, contact, topic, message, consent_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
    l.id,
    l.name,
    l.contact,
    l.topic,
    l.message,
    l.consentAt,
    l.createdAt,
  ]);
}

export async function listLeads(limit: number): Promise<ContactLead[]> {
  const rows = await q(`SELECT * FROM contact_leads ORDER BY created_at DESC LIMIT $1`, [limit]);
  return rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    contact: r.contact as string,
    topic: r.topic as ContactLead["topic"],
    message: r.message as string,
    consentAt: iso(r.consent_at),
    createdAt: iso(r.created_at),
  }));
}

// ---------- assistant conversations ----------

export async function getConversation(sessionId: string): Promise<unknown[]> {
  const [r] = await q<{ messages: unknown }>(`SELECT messages FROM conversations WHERE session_id = $1`, [sessionId]);
  if (!r) return [];
  const m = typeof r.messages === "string" ? JSON.parse(r.messages) : r.messages;
  return Array.isArray(m) ? m : [];
}

export async function saveConversation(sessionId: string, messages: unknown[]) {
  await q(
    `INSERT INTO conversations (session_id, messages, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (session_id) DO UPDATE SET messages = EXCLUDED.messages, updated_at = now()`,
    [sessionId, JSON.stringify(messages)],
  );
}

export async function deleteConversation(sessionId: string) {
  await q(`DELETE FROM conversations WHERE session_id = $1`, [sessionId]);
}
