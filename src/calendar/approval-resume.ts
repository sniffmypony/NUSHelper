import type { ApprovalRecord } from "./approvals.js";
import type { ToolResult } from "./mcp.js";
import { McpCalendarGateway } from "./mcp-gateway.js";
import { CalendarOperations } from "./operations.js";
import type { CalendarStore } from "./types.js";

export async function resumeCalendarApproval(
  store: CalendarStore,
  record: ApprovalRecord,
  execute: (name: string, args: Record<string, unknown>) => Promise<ToolResult>,
  now: () => Date = () => new Date(),
): Promise<string> {
  const pending = await store.getPending(record.operationId!, record.ownerId);
  if (!pending || record.name !== `${pending.kind}_event`)
    throw new Error("The original calendar action changed.");
  const gateway = new McpCalendarGateway(
    async () => {
      throw new Error("Only the approved continuation may execute.");
    },
    undefined,
    execute,
  );
  const operations = new CalendarOperations(store, gateway, now);
  // This exact write was already confirmed and passed its clash check
  // before Google paused it. Resume only that write, while still using the
  // normal pending-operation claim, create guard, mapping and completion.
  const result =
    pending.kind === "create"
      ? await operations.confirmCreate(
          pending.operationId,
          record.ownerId,
          true,
        )
      : pending.kind === "update"
        ? await operations.confirmUpdate(
            pending.operationId,
            record.ownerId,
            true,
          )
        : await operations.confirmDelete(pending.operationId, record.ownerId);
  if (
    ["created", "updated", "already-completed"].includes(result.status) &&
    "mapping" in result
  )
    return `Calendar event ${result.status === "already-completed" ? "already saved" : result.status}: ${result.mapping.title}. This event is complete.`;
  if (result.status === "deleted" || result.status === "already-deleted")
    return "The calendar event is deleted.";
  throw new Error(
    "This event could not be resumed. Check Google Calendar before sending it again.",
  );
}
