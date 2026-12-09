import { error, json, withAuth } from "@/lib/http";
import { linkFolio, unlinkFolio } from "@/lib/services/linking";

// Admin-only: link or unlink an investor's provider record (folios) to their login.
export const POST = withAuth(
  async ({ user }, req) => {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (body.action === "link") {
      const r = await linkFolio(user.id, { userId: body.userId, provider: body.provider, providerRef: body.providerRef });
      if (!r.ok) return error(r.code, r.message, r.code === "LINKED_ELSEWHERE" || r.code === "ALREADY_LINKED" ? 409 : 400);
      return json({ accountId: r.account.id, providerRef: r.account.providerInvestorRef, sync: r.sync, resolvedRequests: r.resolvedRequests }, 201);
    }
    if (body.action === "unlink") {
      const r = await unlinkFolio(user.id, body.accountId);
      if (!r.ok) return error("INVALID", r.message, 400);
      return json({ ok: true });
    }
    return error("INVALID", "Unknown action", 400);
  },
  { role: "admin", mutating: true },
);
