import { startSignup } from "@/lib/auth/session";
import { validateSignup } from "@/lib/auth/signup";
import { error, json, sameOrigin } from "@/lib/http";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  if (!sameOrigin(req)) return error("FORBIDDEN", "Cross-origin request rejected", 403);
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  if (!rateLimit(`signup:${ip}`, 5, 60 * 60 * 1000)) return error("RATE_LIMITED", "Too many sign-up attempts. Try again later.", 429);

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return error("INVALID", "Fill in the form to continue.", 400);
  const v = validateSignup(body);
  if (!v.ok) return json({ error: { code: "INVALID", message: v.message, field: v.field } }, 400);

  const result = await startSignup(v.value);
  if (!result.ok) {
    return json(
      { error: { code: "EMAIL_TAKEN", message: "An account with this email already exists. Sign in instead.", field: "email" } },
      409,
    );
  }
  return json(result.challenge, 201);
}
