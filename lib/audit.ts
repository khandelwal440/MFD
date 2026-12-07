import { newId } from "./db/client";
import { insertAudit } from "./db/repo";
import type { AuditEvent } from "./db/types";

// Audit events record who did what and the outcome. Never put tokens,
// passwords, PAN, bank data or message content in here.
export async function audit(e: Omit<AuditEvent, "id" | "timestamp" | "requestId"> & { requestId?: string }) {
  const event: AuditEvent = {
    id: newId(),
    timestamp: new Date().toISOString(),
    requestId: e.requestId ?? newId(),
    ...e,
  };
  try {
    await insertAudit(event);
  } catch (err) {
    // Losing an audit row must not break the user's request, but it must be visible.
    console.error("[audit] failed to record", event.action, err instanceof Error ? err.message : err);
  }
  return event;
}
