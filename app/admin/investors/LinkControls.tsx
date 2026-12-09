"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type Account = { id: string; provider: string; ref: string; status: string };
type Provider = { id: string; label: string; enabled: boolean };

async function post(body: unknown) {
  const res = await fetch("/api/admin/accounts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message ?? "Something went wrong.");
  return data;
}

export default function LinkControls({
  userId,
  investorName,
  canLink,
  accounts,
  providers,
  sampleRefs,
}: {
  userId: string;
  investorName: string;
  canLink: boolean;
  accounts: Account[];
  providers: Provider[];
  sampleRefs: string[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const enabled = providers.filter((p) => p.enabled);

  async function link(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setErr(null);
    setOk(null);
    setBusy(true);
    try {
      const d = await post({ action: "link", userId, provider: f.get("provider"), providerRef: f.get("providerRef") });
      setOk(
        `Linked ${d.providerRef}. Sync ${d.sync.status}${d.sync.errorCode ? ` (${d.sync.errorCode})` : ` — ${d.sync.recordCount} records`}.` +
          (d.resolvedRequests ? ` Closed ${d.resolvedRequests} linking request${d.resolvedRequests > 1 ? "s" : ""}.` : ""),
      );
      form.reset();
      router.refresh();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function unlink(a: Account) {
    if (!window.confirm(`Unlink ${a.ref} from ${investorName}? They will lose access to this portfolio in the portal.`)) return;
    setErr(null);
    setOk(null);
    setBusy(true);
    try {
      await post({ action: "unlink", accountId: a.id });
      setOk(`Unlinked ${a.ref}.`);
      router.refresh();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const listId = `refs-${userId}`;
  return (
    <div>
      {accounts.length > 0 && (
        <ul className="link-list">
          {accounts.map((a) => (
            <li key={a.id}>
              <span>
                <code>{a.ref}</code> <span className="muted">· {a.provider}</span>{" "}
                <span className={`pill ${a.status === "verified" ? "success" : "neutral"}`}>{a.status === "verified" ? "linked" : a.status}</span>
              </span>
              {a.status === "verified" && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => unlink(a)}>
                  Unlink
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canLink ? (
        <form className="link-form" onSubmit={link}>
          <select name="provider" aria-label="Provider" defaultValue={enabled[0]?.id} disabled={busy}>
            {providers.map((p) => (
              <option key={p.id} value={p.id} disabled={!p.enabled}>
                {p.label}
                {p.enabled ? "" : " (awaiting approval)"}
              </option>
            ))}
          </select>
          <input
            name="providerRef"
            aria-label="Provider investor reference"
            placeholder="Investor reference"
            required
            maxLength={40}
            list={sampleRefs.length ? listId : undefined}
            disabled={busy}
          />
          {sampleRefs.length > 0 && (
            <datalist id={listId}>
              {sampleRefs.map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
          )}
          <button className="btn btn-primary btn-sm" disabled={busy || enabled.length === 0}>
            {busy ? "Working…" : "Link"}
          </button>
        </form>
      ) : (
        <p className="hint">Can link once the investor verifies their email.</p>
      )}
      {err && (
        <div className="form-error" role="alert" style={{ marginTop: 8 }}>
          {err}
        </div>
      )}
      {ok && (
        <div className="form-ok" role="status" style={{ marginTop: 8 }}>
          {ok}
        </div>
      )}
    </div>
  );
}
