import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import {
  CalendarApprovalRequired,
  CalendarMcpError,
  callCalendarTool,
  type CalendarChallenge,
  type ToolResult,
} from "./mcp.js";

export interface ApprovalRecord {
  id: string;
  revision: string;
  ownerId: string;
  operationId?: string;
  binding: string;
  name: string;
  args: Record<string, unknown>;
  challenge: CalendarChallenge;
  status: "pending" | "processing" | "completed" | "denied" | "failed";
  expiresAt: number;
  // One-use delivery of the exact read that Google already executed. Kept
  // encrypted so Allow once can continue its event without another read.
  readResult?: ToolResult;
}

// Storage uses an encrypted envelope and compare-and-swap. A processing
// request is never reclaimed: a lost response to a write is uncertain.
export interface ApprovalStore {
  list(ownerId: string): Promise<ApprovalRecord[]>;
  get(id: string, ownerId: string): Promise<ApprovalRecord | null>;
  create(record: ApprovalRecord): Promise<void>;
  replace(before: ApprovalRecord, after: ApprovalRecord): Promise<boolean>;
}

export interface ApprovalDependencies {
  store: ApprovalStore;
  ownerId(): string;
  binding(): string;
  accessToken(): Promise<string>;
  now?(): number;
  fetchImpl?: typeof fetch;
  // Confirm the original preview is still live and belongs to this owner.
  validateOperation?(operationId: string, ownerId: string): Promise<number>;
  // Re-enter the normal mapping/completion code for a previously confirmed
  // write, using only the exact paused provider call, with no write retries.
  resumeOperation?(
    record: ApprovalRecord,
    execute: (
      name: string,
      args: Record<string, unknown>,
    ) => Promise<ToolResult>,
  ): Promise<string>;
}

export type ApprovalView = Omit<
  ApprovalRecord,
  "binding" | "args" | "challenge" | "ownerId" | "operationId" | "readResult"
> & {
  details: string[];
  forms: CalendarChallenge["forms"];
};

export type ApprovalSelections = Record<string, Record<string, string>>;

export function approvalResponses(
  record: ApprovalRecord,
  selections: ApprovalSelections,
): Record<string, unknown> {
  if (
    !selections ||
    typeof selections !== "object" ||
    Array.isArray(selections) ||
    Object.keys(selections).length !== record.challenge.forms.length
  )
    throw new Error("Choose an option for each Google approval.");
  const responses: Record<string, unknown> = Object.create(null);
  for (const form of record.challenge.forms) {
    const selected = selections[form.id];
    if (
      !selected ||
      typeof selected !== "object" ||
      Array.isArray(selected) ||
      Object.keys(selected).length !== form.fields.length
    )
      throw new Error("Choose an option for each Google approval.");
    const content: Record<string, string> = Object.create(null);
    for (const field of form.fields) {
      if (
        !Object.prototype.hasOwnProperty.call(selected, field.name) ||
        !field.choices.some((choice) => choice.value === selected[field.name])
      )
        throw new Error("That choice was not offered by Google.");
      content[field.name] = selected[field.name]!;
    }
    responses[form.id] = { action: "accept", content };
  }
  return responses;
}

const sameArguments = (
  left: Record<string, unknown>,
  right: Record<string, unknown>,
) =>
  JSON.stringify(
    Object.entries(left).sort(([a], [b]) => a.localeCompare(b)),
  ) ===
  JSON.stringify(Object.entries(right).sort(([a], [b]) => a.localeCompare(b)));

export function googleApprovals(deps: ApprovalDependencies) {
  const now = deps.now ?? Date.now;
  const ensureOwner = (ownerId: string) => {
    if (ownerId !== deps.ownerId())
      throw new Error("This approval belongs to another account.");
  };
  const view = (record: ApprovalRecord): ApprovalView => ({
    id: record.id,
    revision: record.revision,
    name: record.name,
    status: record.status,
    expiresAt: record.expiresAt,
    // Only useful action details, never opaque request state or credentials.
    details: [
      ["summary", "Event"],
      ["startTime", "Starts"],
      ["endTime", "Ends"],
      ["timeZone", "Timezone"],
      ["calendarId", "Calendar"],
      ["eventId", "Event ID"],
    ].flatMap(([key, label]) => {
      const value = record.args[key!];
      if (typeof value !== "string") return [];
      const date =
        key === "startTime" || key === "endTime"
          ? DateTime.fromISO(value, { zone: "Asia/Singapore" })
          : null;
      return [
        `${label}: ${date?.isValid ? date.toFormat(record.args.allDay ? "d LLL yyyy" : "d LLL yyyy, h:mm a") : value}`,
      ];
    }),
    forms: record.challenge.forms,
  });

  return {
    async list(ownerId: string): Promise<ApprovalView[]> {
      ensureOwner(ownerId);
      return (await deps.store.list(ownerId))
        .filter(
          (row) =>
            row.status === "processing" ||
            row.status === "failed" ||
            (row.status === "pending" && row.expiresAt > now()),
        )
        .map(view);
    },

    async call(
      name: string,
      args: Record<string, unknown>,
      operationId?: string,
    ): Promise<ToolResult> {
      const ownerId = deps.ownerId();
      const binding = deps.binding();
      const related = (await deps.store.list(ownerId)).filter((row) =>
        operationId
          ? row.operationId === operationId
          : !row.operationId &&
            row.binding === binding &&
            row.name === name &&
            sameArguments(row.args, args) &&
            row.expiresAt > now(),
      );
      const prior = related.find((row) =>
        ["pending", "processing", "failed"].includes(row.status),
      );
      if (prior?.status === "pending")
        throw new CalendarApprovalRequired(prior.name);
      if (prior)
        throw new CalendarMcpError(
          "The previous calendar action is being handled or its result is uncertain. Check its status in website Settings and Google Calendar before sending another request.",
        );
      const receipt = related.find(
        (row) =>
          row.status === "completed" &&
          row.readResult &&
          row.expiresAt > now() &&
          row.binding === binding &&
          row.name === name &&
          sameArguments(row.args, args),
      );
      if (receipt) {
        const { readResult, ...consumed } = receipt;
        if (!(await deps.store.replace(receipt, consumed)))
          throw new CalendarMcpError(
            "This calendar read is already being resumed. Please check its status.",
          );
        return readResult!;
      }
      return callCalendarTool(
        name,
        args,
        await deps.accessToken(),
        deps.fetchImpl,
        {
          async onApproval(challenge) {
            const expiry =
              operationId && deps.validateOperation
                ? await deps.validateOperation(operationId, ownerId)
                : now() + 15 * 60_000;
            await deps.store.create({
              id: randomUUID(),
              revision: randomUUID(),
              ownerId,
              operationId,
              binding,
              name,
              args,
              challenge,
              status: "pending",
              expiresAt: Math.min(expiry, now() + 15 * 60_000),
            });
            throw new CalendarApprovalRequired(name);
          },
        },
      );
    },

    async resolve(
      id: string,
      ownerId: string,
      selections: ApprovalSelections,
      revision: string,
    ): Promise<{ message: string }> {
      ensureOwner(ownerId);
      const record = await deps.store.get(id, ownerId);
      if (
        !record ||
        record.revision !== revision ||
        record.status !== "pending" ||
        record.expiresAt <= now()
      )
        throw new Error(
          "This approval has expired or was already handled. Send the calendar request again.",
        );
      if (record.binding !== deps.binding())
        throw new Error(
          "Google connection or calendar changed. Send the calendar request again.",
        );
      const inputResponses = approvalResponses(record, selections);
      // Validate before claiming; stale, cancelled or replaced previews cannot
      // be executed by an old browser tab.
      if (record.operationId && deps.validateOperation)
        await deps.validateOperation(record.operationId, ownerId);
      const processing = { ...record, status: "processing" as const };
      if (!(await deps.store.replace(record, processing)))
        throw new Error(
          "This approval is already being handled. Refresh its status.",
        );
      const finish = async (
        status: ApprovalRecord["status"],
        readResult?: ToolResult,
      ) => {
        if (
          !(await deps.store.replace(processing, {
            ...processing,
            status,
            ...(readResult ? { readResult } : {}),
          }))
        )
          throw new Error(
            "The calendar result could not be saved. Check Google Calendar before trying again.",
          );
      };
      let executed = false;
      const execute = async (name: string, args: Record<string, unknown>) => {
        if (
          executed ||
          name !== record.name ||
          !sameArguments(args, record.args)
        )
          throw new Error(
            "The pending calendar action changed. Send it again.",
          );
        if (record.binding !== deps.binding())
          throw new Error("Google connection changed.");
        executed = true;
        return callCalendarTool(
          record.name,
          record.args,
          await deps.accessToken(),
          deps.fetchImpl,
          {
            continuation: {
              requestState: record.challenge.requestState,
              inputResponses,
            },
            async onApproval(challenge) {
              // Google can ask a further question. Persist it without selecting
              // a choice or automatically replaying the request.
              if (
                !(await deps.store.replace(processing, {
                  ...processing,
                  revision: randomUUID(),
                  challenge,
                  status: "pending",
                }))
              )
                throw new Error(
                  "Could not save Google's next approval request.",
                );
              throw new CalendarApprovalRequired(record.name);
            },
          },
        );
      };
      try {
        const write = ![
          "list_events",
          "get_event",
          "list_calendars",
          "get_calendar",
        ].includes(record.name);
        let message: string;
        let readResult: ToolResult | undefined;
        if (write && record.operationId) {
          if (!deps.resumeOperation)
            throw new Error("Calendar resumption is unavailable.");
          message = await deps.resumeOperation(record, execute);
        } else {
          const result = await execute(record.name, record.args);
          if (!write) readResult = result;
          message = write
            ? "The calendar action completed. Any persistent permission you selected is saved by Google."
            : "Calendar read completed. If you chose Always allow, Google remembers that permission. Return to your event and press Create again, or resend it if its preview expired.";
        }
        await finish("completed", readResult);
        return { message };
      } catch (error) {
        if (error instanceof CalendarApprovalRequired)
          return {
            message:
              "Google needs another approval. Review the updated request below.",
          };
        const denied =
          error instanceof CalendarMcpError &&
          /approval was declined/.test(error.message);
        await finish(denied ? "denied" : "failed");
        // Never echo raw upstream bodies or unexpected exception text.
        return {
          message: denied
            ? "Approval declined. The calendar action was not executed."
            : error instanceof CalendarMcpError
              ? `${error.message} Check Google Calendar before sending a new request; this approval will not be retried.`
              : "The action could not be confirmed. Check Google Calendar before sending a new request; this approval will not be retried.",
        };
      }
    },
  };
}

export type GoogleApprovals = ReturnType<typeof googleApprovals>;
