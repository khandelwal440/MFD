import { beforeEach, describe, expect, it } from "vitest";
import { resetDbForTests, type Db } from "@/lib/db/client";
import { findUserByLogin, listVerifiedAccounts } from "@/lib/db/repo";
import { AccessError, getHoldings, getPortfolioSummary, getTransactions } from "@/lib/services/portfolio";
import { syncAccount } from "@/lib/sync/worker";
import { mockControls } from "@/lib/providers/mock";
import { executeTool, TOOL_DEFINITIONS } from "@/lib/ai/tools";
import { redactSensitive } from "@/lib/services/support";

let db: Db;
const userId = async (email: string) => (await findUserByLogin(email))!.id;
const accountOf = async (email: string) => (await listVerifiedAccounts(await userId(email)))[0];

beforeEach(async () => {
  db = await resetDbForTests();
  mockControls.failMode = "none";
  mockControls.failuresRemaining = 0;
});

describe("database", () => {
  it("applies migrations and seeds demo users once", async () => {
    const [{ n }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM users`);
    expect(n).toBe(3);
    const [{ m }] = await db.query<{ m: number }>(`SELECT count(*)::int AS m FROM schema_migrations`);
    expect(m).toBeGreaterThan(0);
  });

  it("returns dates as plain YYYY-MM-DD strings and amounts as numbers", async () => {
    const r = await getTransactions(await userId("priya@example.test"), { limit: 1 });
    expect(r.transactions[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof r.transactions[0].amount).toBe("number");
  });
});

describe("account isolation", () => {
  it("each investor sees only their own holdings", async () => {
    const a = await getHoldings(await userId("priya@example.test"));
    const b = await getHoldings(await userId("rahul@example.test"));
    expect(a.holdings.length).toBeGreaterThan(0);
    expect(b.holdings.length).toBeGreaterThan(0);
    const aFolios = new Set(a.holdings.map((h) => h.folio));
    expect(b.holdings.some((h) => aFolios.has(h.folio))).toBe(false);
  });

  it("admins and unlinked users have no portfolio access", async () => {
    await expect(getPortfolioSummary(await userId("admin@example.test"))).rejects.toBeInstanceOf(AccessError);
  });

  it("withdrawn consent blocks access", async () => {
    const id = await userId("priya@example.test");
    await db.query(`UPDATE consents SET withdrawn_at = now() WHERE user_id = $1 AND purpose = 'portfolio_display'`, [id]);
    await expect(getHoldings(id)).rejects.toMatchObject({ code: "CONSENT_REQUIRED" });
  });

  it("AI tools ignore injected identifiers and only return the caller's data", async () => {
    const priya = await userId("priya@example.test");
    const rahul = await userId("rahul@example.test");
    const own = await getHoldings(rahul);
    const r = await executeTool("get_holdings", { category: null, name_contains: null, user_id: priya, investor_ref: "MOCK-INV-1001" }, { userId: rahul, requestId: "t" });
    if (!r.ok) throw new Error(r.message);
    expect((r.data as { holdings: unknown[] }).holdings).toEqual(own.holdings);
  });

  it("no tool schema accepts an identity field", () => {
    for (const t of TOOL_DEFINITIONS) {
      const props = Object.keys((t.input_schema as { properties?: object }).properties ?? {});
      expect(props.some((p) => /user|investor|account|pan|folio/i.test(p))).toBe(false);
    }
  });

  it("rejects tools that are not allowlisted", async () => {
    const r = await executeTool("place_order", { amount: 1000 }, { userId: await userId("priya@example.test"), requestId: "t" });
    expect(r).toMatchObject({ ok: false, error: "UNKNOWN_TOOL" });
  });
});

describe("sync", () => {
  it("is idempotent: re-running does not duplicate transactions", async () => {
    const account = await accountOf("priya@example.test");
    await syncAccount(account);
    const [{ n: first }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM transactions`);
    await syncAccount(account);
    const [{ n: second }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM transactions`);
    expect(first).toBeGreaterThan(0);
    expect(second).toBe(first);
  });

  it("marks data stale when the provider fails after a good sync", async () => {
    const id = await userId("priya@example.test");
    const before = await getPortfolioSummary(id);
    expect(before.freshness.status).toBe("fresh");
    mockControls.failMode = "TEMP_UNAVAILABLE";
    mockControls.failuresRemaining = -1;
    const job = await syncAccount(await accountOf("priya@example.test"));
    expect(job.status).toBe("failed");
    expect(job.attempts).toBe(3); // bounded retries for a transient error
    const after = await getPortfolioSummary(id);
    expect(after.freshness.status).toBe("stale");
    expect(after.currentValue).toBe(before.currentValue); // last good figures retained
  });

  it("does not retry non-transient errors", async () => {
    mockControls.failMode = "AUTH_EXPIRED";
    mockControls.failuresRemaining = -1;
    const job = await syncAccount(await accountOf("priya@example.test"));
    expect(job.attempts).toBe(1);
    expect(job.errorCode).toBe("AUTH_EXPIRED");
  });

  it("caps transaction page size", async () => {
    const r = await getTransactions(await userId("priya@example.test"), { limit: 10_000 });
    expect(r.transactions.length).toBeLessThanOrEqual(50);
  });
});

describe("redaction", () => {
  it("removes PAN, long numbers and emails", () => {
    expect(redactSensitive("PAN ABCDE1234F folio 1098765432 mail a@b.com")).toBe("PAN [PAN removed] folio [number removed] mail [email removed]");
  });
});
