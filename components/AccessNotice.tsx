import Link from "next/link";
import { AccessError } from "@/lib/services/portfolio";

// Rendered when the investor has no verified account link or no consent.
export default function AccessNotice({ error }: { error: AccessError }) {
  if (error.code === "CONSENT_REQUIRED") {
    return (
      <div className="card empty">
        <h2>Consent needed</h2>
        <p>We need your consent before showing portfolio data in the portal.</p>
        <Link className="btn btn-primary" href="/portal/support">
          Contact support
        </Link>
      </div>
    );
  }
  return (
    <div className="card empty">
      <h2>Your account is ready — let&apos;s link your investments</h2>
      <p>
        To show your mutual funds here, we need to match your login to your folios with the fund registrars. Send us a request and our team
        will verify your details with you, usually within one working day.
      </p>
      <ol className="muted" style={{ textAlign: "left", maxWidth: 460, margin: "0 auto 18px" }}>
        <li>Send a folio-linking request below.</li>
        <li>We confirm your PAN and folios with you by phone or email.</li>
        <li>Your holdings, transactions and SIPs appear here automatically.</li>
      </ol>
      <Link className="btn btn-primary" href="/portal/support?topic=account_linking">
        Request folio linking
      </Link>
    </div>
  );
}

export async function withAccess<T>(fn: () => Promise<T>): Promise<{ data: T; error: null } | { data: null; error: AccessError }> {
  try {
    return { data: await fn(), error: null };
  } catch (e) {
    if (e instanceof AccessError) return { data: null, error: e };
    throw e;
  }
}
