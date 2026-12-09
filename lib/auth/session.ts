import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { newId } from "../db/client";
import {
  activatePendingUser,
  claimPendingLoginAttempt,
  createSession,
  deletePendingLogin,
  findUserByLogin,
  getSession,
  getUser,
  replacePendingLogin,
  revokeSession,
  touchSession,
  upsertPendingInvestor,
} from "../db/repo";
import type { User } from "../db/types";
import { OTP_TTL_MS, SESSION_COOKIE, SESSION_TTL_MS, sessionSecret } from "../config";
import { hashPassword, sha256, verifyPassword } from "./password";
import type { SignupInput } from "./signup";
import { audit } from "../audit";

const MAX_OTP_ATTEMPTS = 5;

function sign(value: string): string {
  const mac = createHmac("sha256", sessionSecret()).update(value).digest("base64url");
  return `${value}.${mac}`;
}

function unsign(token: string): string | null {
  const i = token.lastIndexOf(".");
  if (i < 0) return null;
  const value = token.slice(0, i);
  const expected = Buffer.from(sign(value));
  const actual = Buffer.from(token);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return value;
}

type OtpChallenge = { pendingId: string; devOtp?: string };

// Issues a one-time code for the user. Delivered out of band in production
// (SMS/email — not wired yet); shown in the response and console in development.
async function issueOtp(userId: string, loginSubject: string): Promise<OtpChallenge> {
  const otp = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const pendingId = newId();
  await replacePendingLogin({ id: pendingId, userId, otpHash: sha256(otp), expiresAt: new Date(Date.now() + OTP_TTL_MS) });
  if (process.env.NODE_ENV !== "production") {
    console.log(`[dev] OTP for ${loginSubject}: ${otp}`);
    return { pendingId, devOtp: otp };
  }
  return { pendingId };
}

// Step 1: password check. On success returns a pending-login id for the OTP step.
export async function startLogin(loginSubject: string, password: string): Promise<OtpChallenge | null> {
  const user = await findUserByLogin(loginSubject);
  if (!user || user.status !== "active" || !verifyPassword(password, user.passwordHash)) {
    await audit({ actorType: "anonymous", actorId: null, action: "login.password", targetType: "user", targetId: null, outcome: "denied" });
    return null;
  }
  await audit({ actorType: "user", actorId: user.id, action: "login.password", targetType: "user", targetId: user.id, outcome: "success" });
  return issueOtp(user.id, user.loginSubject);
}

// Investor self-signup. Creates an unverified account and sends a code to the
// email; the account becomes active when that code is entered (completeLogin).
export async function startSignup(input: SignupInput): Promise<{ ok: true; challenge: OtpChallenge } | { ok: false; reason: "EMAIL_TAKEN" }> {
  const created = await upsertPendingInvestor({
    id: newId(),
    email: input.email,
    displayName: input.name,
    mobile: input.mobile,
    passwordHash: hashPassword(input.password),
  });
  if (!created) {
    await audit({ actorType: "anonymous", actorId: null, action: "signup.start", targetType: "user", targetId: null, outcome: "denied" });
    return { ok: false, reason: "EMAIL_TAKEN" };
  }
  await audit({ actorType: "user", actorId: created.userId, action: "signup.start", targetType: "user", targetId: created.userId, outcome: "success" });
  return { ok: true, challenge: await issueOtp(created.userId, input.email) };
}

// Step 2: OTP check. Creates the session and sets the cookie.
export async function completeLogin(pendingId: string, otp: string): Promise<User | null> {
  if (!/^[0-9a-f-]{36}$/i.test(pendingId)) return null;
  const pending = await claimPendingLoginAttempt(pendingId, MAX_OTP_ATTEMPTS);
  if (!pending) return null;
  if (sha256(otp.trim()) !== pending.otpHash) {
    await audit({ actorType: "user", actorId: pending.userId, action: "login.otp", targetType: "user", targetId: pending.userId, outcome: "denied" });
    return null;
  }
  await deletePendingLogin(pendingId);
  let user = await getUser(pending.userId);
  if (user?.status === "pending_verification" && (await activatePendingUser(user.id))) {
    await audit({ actorType: "user", actorId: user.id, action: "signup.verify", targetType: "user", targetId: user.id, outcome: "success" });
    user = { ...user, status: "active" };
  }
  if (!user || user.status !== "active") return null;
  const sessionId = newId();
  await createSession(sessionId, user.id);
  const jar = await cookies();
  jar.set(SESSION_COOKIE, sign(sessionId), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 8 * 60 * 60,
  });
  await audit({ actorType: "user", actorId: user.id, action: "login.otp", targetType: "session", targetId: sessionId, outcome: "success" });
  return user;
}

export interface AuthContext {
  user: User;
  sessionId: string;
}

// Resolves the current user from the cookie. Identity always comes from here,
// never from request bodies, query params or the AI model.
export async function getAuth(): Promise<AuthContext | null> {
  const jar = await cookies();
  const raw = jar.get(SESSION_COOKIE)?.value;
  if (!raw) return null;
  const sessionId = unsign(raw);
  if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId)) return null;
  const session = await getSession(sessionId);
  if (!session || session.revokedAt || Date.now() - Date.parse(session.lastSeenAt) > SESSION_TTL_MS) return null;
  const user = await getUser(session.userId);
  if (!user || user.status !== "active") return null;
  await touchSession(sessionId);
  return { user, sessionId };
}

export async function logout() {
  const auth = await getAuth();
  const jar = await cookies();
  if (auth) {
    await revokeSession(auth.sessionId);
    await audit({ actorType: "user", actorId: auth.user.id, action: "logout", targetType: "session", targetId: auth.sessionId, outcome: "success" });
  }
  jar.delete(SESSION_COOKIE);
}
