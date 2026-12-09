import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }) }));

import { resetDbForTests, type Db } from "@/lib/db/client";
import { findUserByLogin, listInvestorsForAdmin } from "@/lib/db/repo";
import { completeLogin, startSignup } from "@/lib/auth/session";
import { validateSignup } from "@/lib/auth/signup";
import { linkFolio, unlinkFolio } from "@/lib/services/linking";
import { getHoldings } from "@/lib/services/portfolio";
import { createSupportCase } from "@/lib/services/support";
import { mockControls } from "@/lib/providers/mock";

let db: Db;
let adminId: string;

async function newInvestor(email = "new.investor@example.test", verify = true) {
  const v = validateSignup({ name: "New Investor", email, mobile: "9876543210", password: "Secure123", confirmPassword: "Secure123", consent: true });
  if (!v.ok) throw new Error(v.message);
  const r = await startSignup(v.value);
  if (!r.ok) throw new Error("signup failed");
  if (verify) await completeLogin(r.challenge.pendingId, r.challenge.devOtp!);
  return (await findUserByLogin(email))!.id;
}

beforeEach(async () => {
  db = await resetDbForTests();
  mockControls.failMode = "none";
  mockControls.failuresRemaining = 0;
  adminId = (await findUserByLogin("admin@example.test"))!.id;
});

describe("admin folio linking", () => {
  it("links a verified investor, syncs their data, and closes their linking requests", async () => {
    const userId = await newInvestor();
    await createSupportCase(userId, "account_linking", "Please link my folios to this login.", "portal");
    await expect(getHoldings(userId)).rejects.toMatchObject({ code: "NO_LINKED_ACCOUNT" });

    const r = await linkFolio(adminId, { userId, provider: "MOCK", providerRef: " mock-inv-3003 " });
    if (!r.ok) throw new Error(r.message);
    expect(r.account.providerInvestorRef).toBe("MOCK-INV-3003");
    expect(r.sync.status).toBe("success");
    expect(r.resolvedRequests).toBe(1);

    const h = await getHoldings(userId);
    expect(h.holdings.length).toBeGreaterThan(0);
    const [{ open }] = await db.query<{ open: number }>(`SELECT count(*)::int AS open FROM support_cases WHERE user_id = $1 AND status <> 'resolved'`, [userId]);
    expect(open).toBe(0);
    const [{ n }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'admin.account.link' AND outcome = 'success'`);
    expect(n).toBe(1);
  });

  it("refuses a record already linked to another login", async () => {
    const userId = await newInvestor();
    const r = await linkFolio(adminId, { userId, provider: "MOCK", providerRef: "MOCK-INV-1001" }); // Priya's
    expect(r).toMatchObject({ ok: false, code: "LINKED_ELSEWHERE" });
    await expect(getHoldings(userId)).rejects.toMatchObject({ code: "NO_LINKED_ACCOUNT" });
  });

  it("refuses references the provider doesn't know, unapproved providers and bad input", async () => {
    const userId = await newInvestor();
    expect(await linkFolio(adminId, { userId, provider: "MOCK", providerRef: "MOCK-INV-9999" })).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await linkFolio(adminId, { userId, provider: "CAMS", providerRef: "ABC123" })).toMatchObject({ ok: false, code: "NOT_APPROVED" });
    expect(await linkFolio(adminId, { userId, provider: "MOCK", providerRef: "x'; drop" })).toMatchObject({ ok: false, code: "INVALID" });
    expect(await linkFolio(adminId, { userId: "not-a-uuid", provider: "MOCK", providerRef: "MOCK-INV-3003" })).toMatchObject({ ok: false });
    const [{ n }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM investor_accounts`);
    expect(n).toBe(2); // only the seeded links
  });

  it("refuses to link admins or investors who haven't verified their email", async () => {
    expect(await linkFolio(adminId, { userId: adminId, provider: "MOCK", providerRef: "MOCK-INV-3003" })).toMatchObject({ ok: false, code: "INVALID" });
    const pending = await newInvestor("pending@example.test", false);
    expect(await linkFolio(adminId, { userId: pending, provider: "MOCK", providerRef: "MOCK-INV-3003" })).toMatchObject({ ok: false, code: "NOT_VERIFIED" });
  });

  it("does not link when the provider is down", async () => {
    const userId = await newInvestor();
    mockControls.failMode = "TEMP_UNAVAILABLE";
    mockControls.failuresRemaining = -1;
    expect(await linkFolio(adminId, { userId, provider: "MOCK", providerRef: "MOCK-INV-3003" })).toMatchObject({ ok: false, code: "TEMP_UNAVAILABLE" });
  });

  it("unlinking removes access, and the same record can be linked again", async () => {
    const userId = await newInvestor();
    const r = await linkFolio(adminId, { userId, provider: "MOCK", providerRef: "MOCK-INV-3003" });
    if (!r.ok) throw new Error(r.message);
    expect(await unlinkFolio(adminId, r.account.id)).toEqual({ ok: true });
    await expect(getHoldings(userId)).rejects.toMatchObject({ code: "NO_LINKED_ACCOUNT" });
    expect(await unlinkFolio(adminId, r.account.id)).toMatchObject({ ok: false });

    const again = await linkFolio(adminId, { userId, provider: "MOCK", providerRef: "MOCK-INV-3003" });
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.account.id).toBe(r.account.id);
    expect((await getHoldings(userId)).holdings.length).toBeGreaterThan(0);
  });

  it("lists investors with their links and open requests for the admin screen", async () => {
    const userId = await newInvestor();
    await createSupportCase(userId, "account_linking", "Please link my folios to this login.", "portal");
    const rows = await listInvestorsForAdmin();
    expect(rows.map((r) => r.email)).toEqual(expect.arrayContaining(["new.investor@example.test", "priya@example.test", "rahul@example.test"]));
    expect(rows.some((r) => r.email === "admin@example.test")).toBe(false);
    const mine = rows.find((r) => r.id === userId)!;
    expect(mine).toMatchObject({ status: "active", openLinkRequests: 1, accounts: [] });
    expect(rows.find((r) => r.email === "priya@example.test")!.accounts[0].providerInvestorRef).toBe("MOCK-INV-1001");
  });
});
