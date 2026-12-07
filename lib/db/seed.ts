import { randomUUID } from "node:crypto";
import { hashPassword } from "../auth/password";
import type { Db } from "./client";

// Local demo accounts only. These are test credentials for the development
// build; replace with real onboarding before any provider data is connected.
export const DEMO_USERS = [
  { loginSubject: "priya@example.test", password: "Investor@123", displayName: "Priya Sharma", role: "investor", providerRef: "MOCK-INV-1001" },
  { loginSubject: "rahul@example.test", password: "Investor@123", displayName: "Rahul Mehta", role: "investor", providerRef: "MOCK-INV-2002" },
  { loginSubject: "admin@example.test", password: "Admin@123", displayName: "Operations Admin", role: "admin", providerRef: null },
] as const;

// Inserts the demo users once, into an empty users table.
export async function seedDemoData(db: Db) {
  const [{ count }] = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM users`);
  if (count > 0) return;
  await db.tx(async (q) => {
    for (const u of DEMO_USERS) {
      const userId = randomUUID();
      await q.query(`INSERT INTO users (id, login_subject, display_name, role, password_hash) VALUES ($1, $2, $3, $4, $5)`, [
        userId,
        u.loginSubject,
        u.displayName,
        u.role,
        hashPassword(u.password),
      ]);
      if (!u.providerRef) continue;
      await q.query(
        `INSERT INTO investor_accounts (id, user_id, provider, provider_investor_ref, verified_at, status) VALUES ($1, $2, 'MOCK', $3, now(), 'verified')`,
        [randomUUID(), userId, u.providerRef],
      );
      for (const purpose of ["portfolio_display", "ai_assistant"] as const) {
        await q.query(`INSERT INTO consents (id, user_id, purpose, scope, policy_version, granted_at) VALUES ($1, $2, $3, $4, '2026-10', now())`, [
          randomUUID(),
          userId,
          purpose,
          purpose === "portfolio_display" ? "holdings,transactions,sips" : "portfolio_summary,holdings,transactions,sips",
        ]);
      }
    }
  });
  console.log("[db] seeded demo users");
}
