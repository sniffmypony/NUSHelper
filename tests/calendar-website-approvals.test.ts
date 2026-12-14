import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  googleApprovals,
  type ApprovalRecord,
  type ApprovalStore,
} from "../src/calendar/approvals.js";
import {
  CalendarApprovalRequired,
  calendarChallenge,
  type ToolResult,
} from "../src/calendar/mcp.js";
import { McpCalendarGateway } from "../src/calendar/mcp-gateway.js";
import { CalendarOperations } from "../src/calendar/operations.js";
import { resumeCalendarApproval } from "../src/calendar/approval-resume.js";
import { parseCalendarEventMessage } from "../src/calendar/parser.js";
import type {
  CalendarEventMapping,
  CalendarStore,
  PendingCalendarEvent,
} from "../src/calendar/types.js";

const OWNER = "42";
const NOW = Date.parse("2026-12-14T12:00:00Z");
const STATE = "opaque-provider-request-state";
const OPTIONS = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"];

function challenge(options = OPTIONS): ToolResult {
  return {
    resultType: "input_required",
    requestState: STATE,
    inputRequests: {
      approval_choice: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "Approve **Dune at Waterway Point**?",
          requestedSchema: {
            type: "object",
            required: ["approval_choice"],
            properties: {
              approval_choice: {
                type: "string",
                title: "Allow this tool?",
                enum: options,
                enumNames: options.map(
                  (value) =>
                    ({
                      ALLOW_ONCE: "Allow once",
                      ALLOW_TOOL_ALWAYS: "Always allow this tool",
                      DENY_ONCE: "Don't allow",
                    })[value],
                ),
              },
            },
          },
        },
      },
    },
  };
}

class MemoryApprovals implements ApprovalStore {
  rows = new Map<string, ApprovalRecord>();
  async list(ownerId: string) {
    return [...this.rows.values()]
      .filter((row) => row.ownerId === ownerId)
      .map((row) => structuredClone(row));
  }
  async get(id: string, ownerId: string) {
    const row = this.rows.get(id);
    return row?.ownerId === ownerId ? structuredClone(row) : null;
  }
  async create(row: ApprovalRecord) {
    this.rows.set(row.id, structuredClone(row));
  }
  async replace(before: ApprovalRecord, after: ApprovalRecord) {
    if (JSON.stringify(this.rows.get(before.id)) !== JSON.stringify(before))
      return false;
    this.rows.set(after.id, structuredClone(after));
    return true;
  }
}

const selections = (value = "ALLOW_TOOL_ALWAYS") => ({
  approval_choice: { approval_choice: value },
});

function setup(
  options: {
    operationId?: string;
    readApproval?: boolean;
    choices?: string[];
    failResume?: boolean;
    nextChallenge?: boolean;
  } = {},
) {
  const store = new MemoryApprovals();
  let time = NOW;
  let binding = "same-client-account-and-calendar";
  let active = true;
  let effects = 0;
  let readAllowed = !options.readApproval;
  const allowedWrites = new Set<string>();
  let following = options.nextChallenge;
  const server = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const { name, _meta, requestState, inputResponses } = body.params;
    expect(_meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({
      elicitation: { form: {} },
    });
    expect(new Headers(init?.headers).get("MCP-Name")).toBe(name);
    let result: ToolResult;
    if (requestState) {
      expect(requestState).toBe(STATE);
      expect(_meta.requestState).toBeUndefined();
      const choice = inputResponses.approval_choice.content.approval_choice;
      if (choice === "DENY_ONCE")
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            error: {
              message:
                "Action canceled. The user declined the confirmation request.",
              details: [{ reason: "UserDeniedAction" }],
            },
          }),
        );
      if (options.failResume) {
        effects++;
        throw new Error("provider secret must not escape");
      }
      if (following) {
        following = false;
        result = challenge(options.choices);
      } else {
        if (choice === "ALLOW_TOOL_ALWAYS") {
          if (name === "list_events") readAllowed = true;
          else allowedWrites.add(name);
        }
        if (["create_event", "update_event", "delete_event"].includes(name))
          effects++;
        result = {
          resultType: "complete",
          structuredContent:
            name === "list_events"
              ? { events: [] }
              : {
                  id: "google-event-id",
                  htmlLink: "https://calendar.google.com/event",
                },
        };
      }
    } else if (
      (name === "list_events" && !readAllowed) ||
      (["create_event", "update_event", "delete_event"].includes(name) &&
        !allowedWrites.has(name))
    )
      result = challenge(options.choices);
    else {
      if (["create_event", "update_event", "delete_event"].includes(name))
        effects++;
      result = {
        resultType: "complete",
        structuredContent:
          name === "list_events" ? { events: [] } : { id: "google-next-id" },
      };
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result }), {
      headers: { "content-type": "application/json" },
    });
  });
  const validateOperation = vi.fn(async () => {
    if (!active) throw new Error("cancelled");
    return NOW + 15 * 60_000;
  });
  const deps = {
    store,
    ownerId: () => OWNER,
    binding: () => binding,
    accessToken: async () => "fixture-access-only",
    fetchImpl: server,
    now: () => time,
    validateOperation,
    resumeOperation: undefined as Parameters<
      typeof googleApprovals
    >[0]["resumeOperation"],
  };
  const approvals = googleApprovals(deps);
  const queue = (
    name = "create_event",
    args: Record<string, unknown> = {
      calendarId: "primary",
      summary: "Dune",
      startTime: "2026-12-21T14:00:00",
      endTime: "2026-12-21T17:30:00",
    },
  ) => approvals.call(name, args, options.operationId);
  return {
    approvals,
    deps,
    store,
    server,
    queue,
    effects: () => effects,
    setTime: (value: number) => {
      time = value;
    },
    rotate: () => {
      binding = "different-connection";
    },
    cancel: () => {
      active = false;
    },
  };
}

describe("Google's calendar approval on the website", () => {
  it("saves a real challenge without executing a write and exposes only display data", async () => {
    const test = setup();
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
    expect(test.effects()).toBe(0);
    expect(test.server).toHaveBeenCalledTimes(1);
    const views = await test.approvals.list(OWNER);
    expect(views).toHaveLength(1);
    expect(views[0].forms[0].fields[0].choices[1].label).toBe(
      "Always allow this tool",
    );
    expect(JSON.stringify(views)).not.toContain(STATE);
    expect(JSON.stringify(views)).not.toContain("fixture-access");
    expect(JSON.stringify(views)).not.toContain("same-client");
  });

  it("resumes identical arguments and lets Google remember a choice for later actions", async () => {
    const test = setup();
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
    const [ticket] = await test.approvals.list(OWNER);
    const result = await test.approvals.resolve(
      ticket.id,
      OWNER,
      selections(),
      ticket.revision,
    );
    expect(result.message).toContain("completed");
    const calls = test.server.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(calls[1].params.arguments).toEqual(calls[0].params.arguments);
    expect(calls[1].params._meta).toEqual(calls[0].params._meta);
    expect(calls[1].params.inputResponses).toEqual({
      approval_choice: {
        action: "accept",
        content: { approval_choice: "ALLOW_TOOL_ALWAYS" },
      },
    });
    expect(test.effects()).toBe(1);
    await expect(
      test.approvals.resolve(ticket.id, OWNER, selections(), ticket.revision),
    ).rejects.toThrow(/already handled/);
    expect(test.effects()).toBe(1);
    // No local always-allow flag: the simulated Google server remembers it.
    await test.queue("create_event", { summary: "A different event" });
    expect(test.effects()).toBe(2);
    expect(await test.approvals.list(OWNER)).toEqual([]);
  });

  it("does not invent persistent choices or accept incomplete/extra input", async () => {
    const test = setup({ choices: ["ALLOW_ONCE", "DENY_ONCE"] });
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
    const [ticket] = await test.approvals.list(OWNER);
    for (const choice of [
      selections(),
      {},
      { ...selections("ALLOW_ONCE"), extra: {} },
    ]) {
      await expect(
        test.approvals.resolve(ticket.id, OWNER, choice, ticket.revision),
      ).rejects.toThrow();
    }
    expect(test.server).toHaveBeenCalledTimes(1);
    await test.approvals.resolve(
      ticket.id,
      OWNER,
      selections("ALLOW_ONCE"),
      ticket.revision,
    );
    expect(test.effects()).toBe(1);
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
  });

  it("denies an action using the exact offered Google choice", async () => {
    const test = setup();
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
    const [ticket] = await test.approvals.list(OWNER);
    expect(
      (
        await test.approvals.resolve(
          ticket.id,
          OWNER,
          selections("DENY_ONCE"),
          ticket.revision,
        )
      ).message,
    ).toContain("declined");
    expect(test.effects()).toBe(0);
    expect(test.store.rows.get(ticket.id)?.status).toBe("denied");
  });

  it.each(["owner", "expired", "connection", "cancelled"])(
    "rejects %s mismatches before contacting Google",
    async (reason) => {
      const test = setup({ operationId: randomUUID() });
      await expect(test.queue()).rejects.toBeInstanceOf(
        CalendarApprovalRequired,
      );
      const [ticket] = await test.approvals.list(OWNER);
      if (reason === "expired") test.setTime(NOW + 16 * 60_000);
      if (reason === "connection") test.rotate();
      if (reason === "cancelled") test.cancel();
      await expect(
        test.approvals.resolve(
          ticket.id,
          reason === "owner" ? "other" : OWNER,
          selections(),
          ticket.revision,
        ),
      ).rejects.toThrow();
      expect(test.server).toHaveBeenCalledTimes(1);
      expect(test.effects()).toBe(0);
    },
  );

  it("claims a ticket once under concurrent approval submissions", async () => {
    const test = setup();
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
    const [ticket] = await test.approvals.list(OWNER);
    const results = await Promise.allSettled([
      test.approvals.resolve(ticket.id, OWNER, selections(), ticket.revision),
      test.approvals.resolve(ticket.id, OWNER, selections(), ticket.revision),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(test.effects()).toBe(1);
    expect(test.server).toHaveBeenCalledTimes(2);
  });

  it("never retries a write after a lost response and never exposes upstream secrets", async () => {
    const test = setup({ failResume: true });
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
    const [ticket] = await test.approvals.list(OWNER);
    const result = await test.approvals.resolve(
      ticket.id,
      OWNER,
      selections(),
      ticket.revision,
    );
    expect(result.message).toContain("could not be confirmed");
    expect(JSON.stringify(result)).not.toContain("provider secret");
    expect(test.effects()).toBe(1);
    expect(test.store.rows.get(ticket.id)?.status).toBe("failed");
    await expect(
      test.approvals.resolve(ticket.id, OWNER, selections(), ticket.revision),
    ).rejects.toThrow();
    expect(test.effects()).toBe(1);
  });

  it("shows a further Google question without automatically choosing or replaying", async () => {
    const test = setup({ nextChallenge: true });
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
    const [ticket] = await test.approvals.list(OWNER);
    expect(
      (
        await test.approvals.resolve(
          ticket.id,
          OWNER,
          selections(),
          ticket.revision,
        )
      ).message,
    ).toContain("another approval");
    expect(test.effects()).toBe(0);
    expect(test.server).toHaveBeenCalledTimes(2);
    expect(test.store.rows.get(ticket.id)?.status).toBe("pending");
    await expect(
      test.approvals.resolve(ticket.id, OWNER, selections(), ticket.revision),
    ).rejects.toThrow();
  });

  it("blocks a repeated Telegram confirmation while the same operation awaits approval", async () => {
    const test = setup({ operationId: randomUUID() });
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
    await expect(test.queue("list_events", {})).rejects.toBeInstanceOf(
      CalendarApprovalRequired,
    );
    expect(test.server).toHaveBeenCalledTimes(1);
    expect(await test.approvals.list(OWNER)).toHaveLength(1);
  });

  it("rejects malformed and unsupported provider forms without dropping their approval", () => {
    for (const result of [
      { ...challenge(), requestState: undefined },
      { ...challenge(), inputRequests: {} },
      {
        ...challenge(),
        inputRequests: {
          bad: { method: "elicitation/create", params: { mode: "url" } },
        },
      },
    ])
      expect(() => calendarChallenge(result)).toThrow(/unsupported/);
  });

  it("keeps reading permission separate from permission to create an event", async () => {
    const test = setup({ readApproval: true });
    await expect(
      test.queue("list_events", { pageSize: 5 }),
    ).rejects.toBeInstanceOf(CalendarApprovalRequired);
    const [read] = await test.approvals.list(OWNER);
    expect(
      (
        await test.approvals.resolve(
          read.id,
          OWNER,
          selections(),
          read.revision,
        )
      ).message,
    ).toContain("read completed");
    expect(test.effects()).toBe(0);
    await test.queue("list_events", { pageSize: 250 });
    await expect(test.queue()).rejects.toBeInstanceOf(CalendarApprovalRequired);
    expect(test.effects()).toBe(0);
  });

  it("delivers an approved Allow once read to its caller once without another Google call", async () => {
    const test = setup({ readApproval: true, operationId: randomUUID() });
    const args = {
      calendarId: "primary",
      startTime: "2026-12-21T14:00:00",
      endTime: "2026-12-21T17:30:00",
    };
    await expect(test.queue("list_events", args)).rejects.toBeInstanceOf(
      CalendarApprovalRequired,
    );
    const [ticket] = await test.approvals.list(OWNER);
    await test.approvals.resolve(
      ticket.id,
      OWNER,
      selections("ALLOW_ONCE"),
      ticket.revision,
    );
    const count = test.server.mock.calls.length;
    expect(await test.queue("list_events", args)).toMatchObject({
      resultType: "complete",
      structuredContent: { events: [] },
    });
    expect(test.server).toHaveBeenCalledTimes(count);
    expect(JSON.stringify(await test.approvals.list(OWNER))).not.toContain(
      "events",
    );
    await expect(test.queue("list_events", args)).rejects.toBeInstanceOf(
      CalendarApprovalRequired,
    );
    expect(test.server).toHaveBeenCalledTimes(count + 1);
  });
});

it("resumes a Telegram create through normal mapping code, retaining its guard and exact event times", async () => {
  const test = setup();
  let pending: PendingCalendarEvent | null = null;
  let mapping: CalendarEventMapping | null = null;
  const calendar = {
    cancelPending: async () => null,
    findMappingById: async () => mapping,
    findMappingByActionToken: async () => mapping,
    markMappingDeleted: async () => {
      if (mapping) mapping.status = "deleted";
    },
    invalidatePendingForSource: async () => {},
    createPending: async (value) =>
      (pending = {
        ...value,
        status: "pending",
        createdAt: new Date(NOW),
        updatedAt: new Date(NOW),
      }),
    getPending: async () => pending,
    findMappingBySource: async () => mapping,
    claimPending: async (_id, _owner, now) => {
      if (!pending || pending.status !== "pending" || pending.expiresAt <= now)
        return null;
      pending.status = "processing";
      return pending;
    },
    releasePending: async (_id, _owner, _now, unexecutedCreate) => {
      if (
        pending &&
        (pending.status === "processing" ||
          (unexecutedCreate && pending.status === "failed"))
      )
        pending.status = "pending";
    },
    guardServerAssignedCreate: async () => {
      if (pending?.status !== "processing") return false;
      pending.status = "failed";
      return true;
    },
    upsertMapping: async (value) =>
      (mapping = {
        ...value,
        id: 1,
        createdAt: new Date(NOW),
        updatedAt: new Date(NOW),
      }),
    completePending: async () => {
      if (pending) pending.status = "completed";
    },
  } as CalendarStore;
  const gateway = new McpCalendarGateway(
    async () => "fixture",
    undefined,
    (name, args) => test.approvals.call(name, args, pending?.operationId),
  );
  const operations = new CalendarOperations(
    calendar,
    gateway,
    () => new Date(NOW),
  );
  const parsed = parseCalendarEventMessage(
    "2pm-5:30pm, Dune at Waterway Point, 21-12-2026",
  );
  if (!parsed.ok) throw new Error("invalid fixture");
  const draft = await operations.stageEvent(
    OWNER,
    "telegram-chat",
    10,
    0,
    parsed.event,
    null,
  );
  test.deps.resumeOperation = (record, execute) =>
    resumeCalendarApproval(calendar, record, execute, () => new Date(NOW));
  await expect(
    operations.confirmCreate(draft.operationId, OWNER),
  ).rejects.toBeInstanceOf(CalendarApprovalRequired);
  expect(draft.status).toBe("pending");
  expect(mapping).toBeNull();
  const [ticket] = await test.approvals.list(OWNER);
  await test.approvals.resolve(ticket.id, OWNER, selections(), ticket.revision);
  expect(draft.status).toBe("completed");
  expect(mapping).toMatchObject({
    googleEventId: "google-event-id",
    title: "Dune at Waterway Point",
    endDateTime: "2026-12-21T17:30:00+08:00",
  });
  expect(test.effects()).toBe(1);
  expect(
    (await operations.confirmCreate(draft.operationId, OWNER)).status,
  ).toBe("already-completed");
  expect(test.effects()).toBe(1);
  // Updating and deleting use the same website flow, with separate Google
  // tool permissions and the normal mapping lifecycle.
  const current = await calendar.findMappingBySource(
    OWNER,
    "telegram-chat",
    10,
    0,
  );
  const update = await operations.stageEvent(
    OWNER,
    "telegram-chat",
    10,
    0,
    { ...parsed.event, title: "Dune, updated" },
    current,
  );
  await expect(
    operations.confirmUpdate(update.operationId, OWNER),
  ).rejects.toBeInstanceOf(CalendarApprovalRequired);
  const [updateTicket] = await test.approvals.list(OWNER);
  expect(updateTicket.name).toBe("update_event");
  await test.approvals.resolve(
    updateTicket.id,
    OWNER,
    selections(),
    updateTicket.revision,
  );
  expect(mapping).toMatchObject({
    title: "Dune, updated",
    status: "active",
    googleEventId: "google-event-id",
  });
  const deletion = await operations.stageDelete(OWNER, current!.actionToken);
  await expect(
    operations.confirmDelete(deletion!.operationId, OWNER),
  ).rejects.toBeInstanceOf(CalendarApprovalRequired);
  const [deleteTicket] = await test.approvals.list(OWNER);
  expect(deleteTicket.name).toBe("delete_event");
  await test.approvals.resolve(
    deleteTicket.id,
    OWNER,
    selections("ALLOW_ONCE"),
    deleteTicket.revision,
  );
  expect(mapping).toMatchObject({ status: "deleted" });
  expect(test.effects()).toBe(3);
});
