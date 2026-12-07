import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { newId } from "../db/client";
import {
  claimPendingLoginAttempt,
  createSession,
  deletePendingLogin,
  findUserByLogin,
  getSession,
  getUser,
  replacePendingLogin,
  revokeSession,
  touchSession,
} from "../db/repo";
import type { User } from "../db/types";
import { OTP_TTL_MS, SESSION_COOKIE, SESSION_TTL_MS, sessionSecret } from "../config";
import { sha256, verifyPassword } from "./password";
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

// Step 1: password check. On success returns a pending-login id; the OTP is
// delivered out of band (SMS/email in production; console + dev response here).
export async function startLogin(loginSubject: string, password: string): Promise<{ pendingId: string; devOtp?: string } | null> {
  const user = await findUserByLogin(loginSubject);
  if (!user || user.status !== "active" || !verifyPassword(password, user.passwordHash)) {
    await audit({ actorType: "anonymous", actorId: null, action: "login.password", targetType: "user", targetId: null, outcome: "denied" });
    return null;
  }
  const otp = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const pendingId = newId();
  await replacePendingLogin({ id: pendingId, userId: user.id, otpHash: sha256(otp), expiresAt: new Date(Date.now() + OTP_TTL_MS) });
  await audit({ actorType: "user", actorId: user.id, action: "login.password", targetType: "user", targetId: user.id, outcome: "success" });
  if (process.env.NODE_ENV !== "production") {
    console.log(`[dev] OTP for ${user.loginSubject}: ${otp}`);
    return { pendingId, devOtp: otp };
  }
  return { pendingId };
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
  const user = await getUser(pending.userId);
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
