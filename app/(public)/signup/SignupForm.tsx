"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

type Details = { name: string; email: string; mobile: string; password: string; confirmPassword: string; consent: boolean };

class FormError extends Error {
  constructor(
    message: string,
    public field?: string,
  ) {
    super(message);
  }
}

async function post(url: string, body: unknown) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new FormError(data?.error?.message ?? "Something went wrong. Please try again.", data?.error?.field);
  return data;
}

export default function SignupForm() {
  const router = useRouter();
  const [step, setStep] = useState<"details" | "otp">("details");
  const [pendingId, setPendingId] = useState("");
  const [devOtp, setDevOtp] = useState<string | null>(null);
  const [err, setErr] = useState<{ message: string; field?: string } | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const details = useRef<Details | null>(null);

  async function requestCode(d: Details) {
    const data = await post("/api/auth/signup", d);
    setPendingId(data.pendingId);
    setDevOtp(data.devOtp ?? null);
  }

  async function onDetails(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const d: Details = {
      name: String(f.get("name") ?? ""),
      email: String(f.get("email") ?? ""),
      mobile: String(f.get("mobile") ?? ""),
      password: String(f.get("password") ?? ""),
      confirmPassword: String(f.get("confirmPassword") ?? ""),
      consent: f.get("consent") === "on",
    };
    setErr(null);
    setInfo(null);
    setBusy(true);
    try {
      await requestCode(d);
      details.current = d;
      setStep("otp");
    } catch (e) {
      const fe = e as FormError;
      setErr({ message: fe.message, field: fe.field });
      // Show the message (top of the card) and put the cursor in the field to fix.
      requestAnimationFrame(() => {
        document.getElementById("signup-error")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        if (fe.field) document.getElementById(fe.field)?.focus({ preventScroll: true });
      });
    } finally {
      setBusy(false);
    }
  }

  async function onOtp(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setErr(null);
    setInfo(null);
    setBusy(true);
    try {
      const data = await post("/api/auth/verify", { pendingId, otp: String(f.get("otp") ?? "") });
      details.current = null;
      router.replace(data.redirect);
      router.refresh();
    } catch (e) {
      setErr({ message: (e as Error).message });
      setBusy(false);
    }
  }

  async function resend() {
    if (!details.current) return setStep("details");
    setErr(null);
    setBusy(true);
    try {
      await requestCode(details.current);
      setInfo("We've sent a new code.");
    } catch (e) {
      setErr({ message: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const invalid = (field: string) => (err?.field === field ? { "aria-invalid": true as const, "aria-describedby": "signup-error" } : {});

  return (
    <div className="card auth-card">
      <h1 style={{ fontSize: "1.5rem" }}>{step === "details" ? "Create your investor account" : "Verify your email"}</h1>
      <p className="muted">
        {step === "details"
          ? "Track your mutual funds, SIPs and statements in one place."
          : `Enter the 6-digit code we sent to ${details.current?.email ?? "your email"}.`}
      </p>
      {err && (
        <div className="form-error" role="alert" id="signup-error">
          {err.message}
          {err.field === "email" && err.message.includes("already exists") && (
            <>
              {" "}
              <Link href="/login">Go to login</Link>
            </>
          )}
        </div>
      )}
      {info && (
        <div className="form-ok" role="status">
          {info}
        </div>
      )}

      {step === "details" ? (
        <form key="details" onSubmit={onDetails}>
          <div className="field">
            <label htmlFor="name">Full name (as on PAN)</label>
            <input id="name" name="name" autoComplete="name" required minLength={2} maxLength={80} autoFocus {...invalid("name")} />
          </div>
          <div className="field">
            <label htmlFor="email">Email</label>
            <input id="email" name="email" type="email" autoComplete="email" required maxLength={254} {...invalid("email")} />
          </div>
          <div className="field">
            <label htmlFor="mobile">Mobile number</label>
            <input
              id="mobile"
              name="mobile"
              type="tel"
              inputMode="numeric"
              autoComplete="tel-national"
              placeholder="10-digit mobile"
              required
              {...invalid("mobile")}
            />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              maxLength={128}
              {...invalid("password")}
            />
            <div className="hint">At least 8 characters, with a letter and a number.</div>
          </div>
          <div className="field">
            <label htmlFor="confirmPassword">Confirm password</label>
            <input
              id="confirmPassword"
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              required
              {...invalid("confirmPassword")}
            />
          </div>
          <div className="field" style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
            <input id="consent" name="consent" type="checkbox" style={{ width: "auto", marginTop: 4 }} required {...invalid("consent")} />
            <label htmlFor="consent" style={{ fontWeight: 400 }}>
              I agree to the <Link href="/disclosures">terms and disclosures</Link> and <Link href="/privacy">privacy notice</Link>, and consent to
              my portfolio data being shown in the portal and used by the assistant.
            </label>
          </div>
          <button className="btn btn-primary" style={{ width: "100%" }} disabled={busy}>
            {busy ? "Creating account…" : "Create account"}
          </button>
          <p className="hint" style={{ marginTop: 14 }}>
            Already have an account? <Link href="/login">Log in</Link>
          </p>
        </form>
      ) : (
        <form key="otp" onSubmit={onOtp}>
          <div className="field">
            <label htmlFor="otp">6-digit code</label>
            <input id="otp" name="otp" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required autoFocus />
          </div>
          <button className="btn btn-primary" style={{ width: "100%" }} disabled={busy}>
            {busy ? "Verifying…" : "Verify and continue"}
          </button>
          <div className="row mt" style={{ justifyContent: "space-between" }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setStep("details")}>
              ← Change details
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={resend} disabled={busy}>
              Resend code
            </button>
          </div>
          {devOtp && (
            <div className="dev-note">
              Development mode: no email is sent. Your code is <b>{devOtp}</b> (also printed in the server console).
            </div>
          )}
        </form>
      )}
    </div>
  );
}
