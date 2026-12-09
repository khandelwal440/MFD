import { beforeEach, describe, expect, it, vi } from "vitest";

// completeLogin sets a cookie; capture it instead of needing a request context.
const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (k: string) => (jar.has(k) ? { value: jar.get(k) } : undefined),
    set: (k: string, v: string) => void jar.set(k, v),
    delete: (k: string) => void jar.delete(k),
  }),
}));

import { resetDbForTests, type Db } from "@/lib/db/client";
import { findUserByLogin } from "@/lib/db/repo";
import { completeLogin, startLogin, startSignup } from "@/lib/auth/session";
import { normaliseIndianMobile, validateSignup } from "@/lib/auth/signup";
import { AccessError, getHoldings } from "@/lib/services/portfolio";

let db: Db;
const valid = {
  name: "  Asha   Verma ",
  email: "Asha.Verma@Example.test",
  mobile: "+91 98765 43210",
  password: "Secure123",
  confirmPassword: "Secure123",
  consent: true,
};
const input = () => {
  const v = validateSignup(valid);
  if (!v.ok) throw new Error(v.message);
  return v.value;
};

beforeEach(async () => {
  db = await resetDbForTests();
  jar.clear();
});

describe("signup validation", () => {
  it("normalises name, email and mobile", () => {
    expect(input()).toEqual({ name: "Asha Verma", email: "asha.verma@example.test", mobile: "+919876543210", password: "Secure123" });
  });

  it("accepts common Indian mobile formats and rejects others", () => {
    for (const ok of ["9876543210", "09876543210", "919876543210", "+91-98765-43210", "0091 9876543210"]) {
      expect(normaliseIndianMobile(ok)).toBe("+919876543210");
    }
    for (const bad of ["12345", "5876543210", "98765432101", "abc"]) expect(normaliseIndianMobile(bad)).toBeNull();
  });

  it.each([
    [{ name: "A" }, "name"],
    [{ email: "not-an-email" }, "email"],
    [{ mobile: "12345" }, "mobile"],
    [{ password: "short1", confirmPassword: "short1" }, "password"],
    [{ password: "lettersonly", confirmPassword: "lettersonly" }, "password"],
    [{ confirmPassword: "Different1" }, "confirmPassword"],
    [{ consent: false }, "consent"],
    [{ consent: "true" }, "consent"],
  ])("rejects %o on field %s", (override, field) => {
    const v = validateSignup({ ...valid, ...override });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.field).toBe(field);
  });
});

describe("signup flow", () => {
  it("stores an unverified investor with consents and a hashed password", async () => {
    const r = await startSignup(input());
    expect(r.ok).toBe(true);
    const u = await findUserByLogin("asha.verma@example.test");
    expect(u).toMatchObject({ role: "investor", status: "pending_verification", displayName: "Asha Verma", mobile: "+919876543210" });
    expect(u!.passwordHash).toMatch(/^scrypt\$/);
    expect(u!.passwordHash).not.toContain("Secure123");
    const consents = await db.query<{ purpose: string }>(`SELECT purpose FROM consents WHERE user_id = $1 ORDER BY purpose`, [u!.id]);
    expect(consents.map((c) => c.purpose)).toEqual(["ai_assistant", "portfolio_display"]);
  });

  it("cannot log in until the email code is verified", async () => {
    await startSignup(input());
    expect(await startLogin("asha.verma@example.test", "Secure123")).toBeNull();
  });

  it("verifying the code activates the account, signs in, and then login works", async () => {
    const r = await startSignup(input());
    if (!r.ok) throw new Error("signup failed");
    const wrong = r.challenge.devOtp === "123456" ? "654321" : "123456";
    expect(await completeLogin(r.challenge.pendingId, wrong)).toBeNull();
    expect((await findUserByLogin("asha.verma@example.test"))!.status).toBe("pending_verification");
    const user = await completeLogin(r.challenge.pendingId, r.challenge.devOtp!);
    expect(user).toMatchObject({ status: "active", role: "investor" });
    expect(jar.size).toBe(1); // session cookie set
    const [row] = await db.query<{ verified: boolean }>(`SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE id = $1`, [user!.id]);
    expect(row.verified).toBe(true);
    expect(await startLogin("ASHA.VERMA@example.test", "Secure123")).not.toBeNull();
    expect(await startLogin("asha.verma@example.test", "WrongPass1")).toBeNull();
  });

  it("a new investor has no portfolio access until folios are linked", async () => {
    const r = await startSignup(input());
    if (!r.ok) throw new Error("signup failed");
    const user = await completeLogin(r.challenge.pendingId, r.challenge.devOtp!);
    await expect(getHoldings(user!.id)).rejects.toMatchObject({ code: "NO_LINKED_ACCOUNT" });
    await expect(getHoldings(user!.id)).rejects.toBeInstanceOf(AccessError);
  });

  it("rejects an email that already has an account, in any letter case", async () => {
    const r = await startSignup({ ...input(), email: "PRIYA@example.test".toLowerCase() });
    expect(r).toEqual({ ok: false, reason: "EMAIL_TAKEN" });
    const priya = await findUserByLogin("priya@example.test");
    expect(priya!.displayName).not.toBe("Asha Verma"); // existing account untouched
  });

  it("signing up again before verifying updates the same pending account", async () => {
    await startSignup(input());
    const again = await startSignup({ ...input(), name: "Asha K Verma", password: "Newpass123" });
    expect(again.ok).toBe(true);
    const [{ n }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM users WHERE lower(login_subject) = 'asha.verma@example.test'`);
    expect(n).toBe(1);
    const [{ c }] = await db.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM consents WHERE user_id = (SELECT id FROM users WHERE login_subject = 'asha.verma@example.test')`,
    );
    expect(c).toBe(2);
    expect((await findUserByLogin("asha.verma@example.test"))!.displayName).toBe("Asha K Verma");
  });

  it("an old code stops working once a new one is sent", async () => {
    const first = await startSignup(input());
    const second = await startSignup(input());
    if (!first.ok || !second.ok) throw new Error("signup failed");
    expect(await completeLogin(first.challenge.pendingId, first.challenge.devOtp!)).toBeNull();
    expect(await completeLogin(second.challenge.pendingId, second.challenge.devOtp!)).not.toBeNull();
  });
});
