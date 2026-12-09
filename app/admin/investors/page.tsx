import { requireUser } from "@/lib/auth/guard";
import { listInvestorsForAdmin } from "@/lib/db/repo";
import { listProviders } from "@/lib/providers/registry";
import { MOCK_INVESTOR_REFS } from "@/lib/providers/mock";
import { dateTimeLabel } from "@/lib/format";
import { audit } from "@/lib/audit";
import LinkControls from "./LinkControls";

export const metadata = { title: "Investors" };

export default async function InvestorsPage() {
  const { user } = await requireUser("admin");
  await audit({ actorType: "admin", actorId: user.id, action: "admin.view.investors", targetType: null, targetId: null, outcome: "success" });
  const investors = await listInvestorsForAdmin();
  const providers = listProviders();

  // In development, suggest sample-provider references nobody has linked yet.
  const taken = new Set(investors.flatMap((i) => i.accounts.filter((a) => a.provider === "MOCK").map((a) => a.providerInvestorRef)));
  const sampleRefs = process.env.NODE_ENV === "production" ? [] : MOCK_INVESTOR_REFS.filter((r) => !taken.has(r));

  const needsLink = (i: (typeof investors)[number]) => i.status === "active" && !i.accounts.some((a) => a.status === "verified");
  const sorted = [...investors].sort((a, b) => Number(b.openLinkRequests > 0) - Number(a.openLinkRequests > 0) || Number(needsLink(b)) - Number(needsLink(a)));
  const waiting = investors.filter(needsLink).length;

  return (
    <>
      <div className="page-head">
        <h1>Investors</h1>
        <span className="meta">
          {investors.length} logins · {waiting} awaiting folio link
        </span>
      </div>

      <div className="card">
        <p className="muted" style={{ marginTop: 0 }}>
          Link a login to the investor&apos;s record at the registrar or exchange only after you&apos;ve confirmed who they are (PAN and folio
          details, by phone or email). Linking gives them read-only access to that portfolio and closes their open linking requests.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Investor</th>
                <th>Status</th>
                <th style={{ minWidth: 360 }}>Linked records</th>
              </tr>
            </thead>
            <tbody>
              {sorted.length === 0 && (
                <tr>
                  <td colSpan={3} className="empty">
                    No investors yet.
                  </td>
                </tr>
              )}
              {sorted.map((i) => (
                <tr key={i.id}>
                  <td className="scheme">
                    {i.displayName}
                    <small>
                      {i.email}
                      {i.mobile ? ` · ${i.mobile}` : ""}
                    </small>
                    <small>Joined {dateTimeLabel(i.createdAt)}</small>
                  </td>
                  <td>
                    {i.status === "pending_verification" ? (
                      <span className="pill neutral">email not verified</span>
                    ) : i.status === "locked" ? (
                      <span className="pill failed">locked</span>
                    ) : needsLink(i) ? (
                      <span className="pill PENDING">needs folio link</span>
                    ) : (
                      <span className="pill success">linked</span>
                    )}
                    {i.openLinkRequests > 0 && (
                      <div className="hint" style={{ marginTop: 6 }}>
                        {i.openLinkRequests} open linking request{i.openLinkRequests > 1 ? "s" : ""}
                      </div>
                    )}
                  </td>
                  <td>
                    <LinkControls
                      userId={i.id}
                      investorName={i.displayName}
                      canLink={i.status === "active"}
                      accounts={i.accounts.map((a) => ({ id: a.id, provider: a.provider, ref: a.providerInvestorRef, status: a.status }))}
                      providers={providers}
                      sampleRefs={sampleRefs}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
