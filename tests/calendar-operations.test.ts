import { describe, expect, it, vi } from "vitest";
import { FIXED_TIME_ZONE } from "../src/calendar/config.js";
import { CalendarOperations } from "../src/calendar/operations.js";
import { McpCalendarGateway } from "../src/calendar/mcp-gateway.js";
import type { ParsedCalendarEvent } from "../src/calendar/parser.js";
import type {
  CalendarEventMapping,
  CalendarAgendaEvent,
  CalendarGateway,
  CalendarStore,
  NewPendingCalendarEvent,
  PendingCalendarEvent,
  StoredGoogleEvent,
} from "../src/calendar/types.js";

const CALENDAR_ID = process.env.GOOGLE_CALENDAR_ID?.trim() ?? "";

const OWNER = "123";
const NOW = new Date("2026-08-01T00:00:00Z");

function draft(title = "Homework"): ParsedCalendarEvent {
  return {
    title,
    startDateTime: "2026-08-22T12:00:00+08:00",
    endDateTime: "2026-08-22T18:00:00+08:00",
    allDay: false,
    repeat: null,
    calendarId: CALENDAR_ID,
    timeZone: FIXED_TIME_ZONE,
    isPast: false,
  };
}

class MemoryStore implements CalendarStore {
  pending = new Map<string, PendingCalendarEvent>();
  mappings = new Map<number, CalendarEventMapping>();
  nextId = 1;

  async invalidatePendingForSource(
    ownerId: string,
    chatId: string,
    messageId: number,
    sourceLine: number,
  ) {
    for (const row of this.pending.values()) {
      if (
        row.ownerId === ownerId &&
        row.chatId === chatId &&
        row.messageId === messageId &&
        row.sourceLine === sourceLine &&
        row.status === "pending"
      ) {
        row.status = "cancelled";
      }
    }
  }
  async createPending(value: NewPendingCalendarEvent) {
    const row: PendingCalendarEvent = {
      ...value,
      status: "pending",
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.pending.set(row.operationId, row);
    return row;
  }
  async getPending(operationId: string, ownerId: string) {
    const row = this.pending.get(operationId);
    return row?.ownerId === ownerId ? row : null;
  }
  async claimPending(operationId: string, ownerId: string, now: Date) {
    const row = await this.getPending(operationId, ownerId);
    if (!row || row.status !== "pending" || row.expiresAt <= now) return null;
    row.status = "processing";
    row.updatedAt = now;
    return row;
  }
  async releasePending(operationId: string, ownerId: string, now: Date) {
    const row = await this.getPending(operationId, ownerId);
    if (row?.status === "processing" && row.expiresAt > now)
      row.status = "pending";
  }
  async guardServerAssignedCreate(
    operationId: string,
    ownerId: string,
    now: Date,
  ) {
    const row = await this.getPending(operationId, ownerId);
    if (
      !row ||
      row.kind !== "create" ||
      row.status !== "processing" ||
      row.expiresAt <= now
    )
      return false;
    row.status = "failed";
    row.updatedAt = now;
    return true;
  }
  async completePending(operationId: string, ownerId: string) {
    const row = await this.getPending(operationId, ownerId);
    if (row) row.status = "completed";
  }
  async cancelPending(operationId: string, ownerId: string, now: Date) {
    const row = await this.getPending(operationId, ownerId);
    if (!row || row.status !== "pending") return null;
    row.status = "cancelled";
    row.updatedAt = now;
    return row;
  }
  async findMappingBySource(
    ownerId: string,
    chatId: string,
    messageId: number,
    sourceLine: number,
  ) {
    return (
      [...this.mappings.values()].find(
        (row) =>
          row.ownerId === ownerId &&
          row.chatId === chatId &&
          row.messageId === messageId &&
          row.sourceLine === sourceLine,
      ) ?? null
    );
  }
  async findMappingById(id: number, ownerId: string) {
    const row = this.mappings.get(id);
    return row?.ownerId === ownerId ? row : null;
  }
  async findMappingByActionToken(actionToken: string, ownerId: string) {
    return (
      [...this.mappings.values()].find(
        (row) => row.ownerId === ownerId && row.actionToken === actionToken,
      ) ?? null
    );
  }
  async upsertMapping(
    value: Omit<CalendarEventMapping, "id" | "createdAt" | "updatedAt">,
  ) {
    const existing = await this.findMappingBySource(
      value.ownerId,
      value.chatId,
      value.messageId,
      value.sourceLine,
    );
    const row: CalendarEventMapping = {
      ...value,
      id: existing?.id ?? this.nextId++,
      createdAt: existing?.createdAt ?? NOW,
      updatedAt: NOW,
    };
    this.mappings.set(row.id, row);
    return row;
  }
  async markMappingDeleted(id: number, ownerId: string) {
    const row = await this.findMappingById(id, ownerId);
    if (row) row.status = "deleted";
  }
}

class MemoryGateway implements CalendarGateway {
  agenda: CalendarAgendaEvent[] = [];
  events = new Map<string, StoredGoogleEvent>();
  createCount = 0;
  updateCount = 0;
  deleteCount = 0;
  async checkReadable() {}
  async listRange() {
    return this.agenda;
  }
  async get(eventId: string) {
    return this.events.get(eventId) ?? null;
  }
  async create(eventId: string) {
    this.createCount += 1;
    const value = {
      id: eventId,
      htmlLink: "https://calendar.google.com/event",
    };
    this.events.set(eventId, value);
    return value;
  }
  async update(eventId: string) {
    this.updateCount += 1;
    return this.events.get(eventId) ?? null;
  }
  async delete(eventId: string) {
    this.deleteCount += 1;
    return this.events.delete(eventId)
      ? ("deleted" as const)
      : ("already-deleted" as const);
  }
}

// The four failed confirmations in the owner's report. Exercise the actual
// operations + MCP transport together, including clash detection. A local
// placeholder isn't a Google MCP event id, so looking it up must fail the test.
describe("confirming December plans through stateless Calendar MCP", () => {
  it.each([
    ["Meet pinxin", "24", "12", "18"],
    ["Sing k mitch and loo", "23", "18", "22"],
    ["Send aovan off", "22", "20", "23"],
    ["Dune at waterwaypoint", "21", "14", "17"],
  ])(
    "creates %s on 2026-12-%s once after confirmation",
    async (title, day, start, end) => {
      const calls: Array<{ name: string; arguments: Record<string, unknown> }> =
        [];
      const server = vi.fn<typeof fetch>(async (url, init) => {
        expect(String(url)).toBe("https://calendarmcp.googleapis.com/mcp/v1");
        const request = JSON.parse(String(init?.body));
        if (
          request.method !== "tools/call" ||
          new Headers(init?.headers).get("MCP-Method") !== request.method ||
          new Headers(init?.headers).get("MCP-Name") !== request.params?.name ||
          new Headers(init?.headers).get("MCP-Protocol-Version") !==
            "2026-07-28" ||
          request.params?._meta?.["io.modelcontextprotocol/protocolVersion"] !==
            "2026-07-28"
        )
          return new Response("Unsupported stateful request", { status: 400 });
        calls.push(request.params);
        let result: unknown;
        if (request.params.name === "get_event") {
          // Production rejects the bot's provisional REST-style id with 400.
          // MCP assigns its own id when create_event actually runs.
          return new Response("Invalid event identifier", { status: 400 });
        } else if (request.params.name === "list_events") {
          result = {
            resultType: "complete",
            structuredContent: { events: [] },
          };
        } else if (request.params.name === "create_event") {
          result = {
            resultType: "complete",
            structuredContent: {
              id: "google-chosen-id",
              htmlLink: "https://calendar.google.com/event",
            },
          };
        } else throw new Error("Unexpected tool");
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: request.id, result }),
          { headers: { "content-type": "application/json" } },
        );
      });
      const now = () => new Date("2026-12-14T02:51:00Z");
      const store = new MemoryStore();
      const gateway = new McpCalendarGateway(
        async () => "fake-access-token",
        server,
      );
      const operations = new CalendarOperations(store, gateway, now);
      const pending = await operations.stageEvent(
        OWNER,
        "123",
        900,
        0,
        {
          ...draft(title),
          startDateTime: `2026-12-${day}T${start}:00:00+08:00`,
          endDateTime: `2026-12-${day}T${end}:00:00+08:00`,
        },
        null,
      );
      expect(server).not.toHaveBeenCalled();
      expect(
        await operations.confirmCreate(pending.operationId, OWNER),
      ).toMatchObject({
        status: "created",
        mapping: { googleEventId: "google-chosen-id", title },
      });
      expect(
        await operations.confirmCreate(pending.operationId, OWNER),
      ).toMatchObject({ status: "already-completed" });
      expect(pending.googleEventId).toBeNull();
      expect(calls.map((call) => call.name)).toEqual([
        "list_events",
        "create_event",
      ]);
      expect(calls[1].arguments).toMatchObject({
        summary: title,
        startTime: `2026-12-${day}T${start}:00:00`,
        endTime: `2026-12-${day}T${end}:00:00`,
        timeZone: "Asia/Singapore",
        notificationLevel: "NONE",
      });
    },
  );
});

function setup() {
  const store = new MemoryStore();
  const gateway = new MemoryGateway();
  const operations = new CalendarOperations(
    store,
    gateway,
    () => new Date(NOW),
  );
  return { store, gateway, operations };
}

class ServerIdGateway extends MemoryGateway {
  readonly createIdMode = "server";
  async get(): Promise<StoredGoogleEvent | null> {
    throw new Error("A provisional id must not be looked up through MCP");
  }
  async create() {
    return super.create(`google-id-${this.createCount + 1}`);
  }
}

function serverIdSetup() {
  const store = new MemoryStore();
  const gateway = new ServerIdGateway();
  let clock = NOW;
  const operations = new CalendarOperations(store, gateway, () => clock);
  return {
    store,
    gateway,
    operations,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
  };
}

describe("creation when Google assigns the event id", () => {
  it("accepts an old preview's provisional id without looking it up, and saves Google's returned id", async () => {
    const { store, gateway, operations } = serverIdSetup();
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      20,
      0,
      draft(),
      null,
    );
    pending.googleEventId = `tg${"a".repeat(40)}`; // Preview from before this fix.
    const get = vi.spyOn(gateway, "get");
    const create = vi.spyOn(gateway, "create");
    const result = await operations.confirmCreate(pending.operationId, OWNER);
    expect(result).toMatchObject({
      status: "created",
      mapping: { googleEventId: "google-id-1" },
    });
    expect(get).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(store.pending.get(pending.operationId)?.status).toBe("completed");
  });

  it("records a durable attempt before calling create, and double clicks only submit once", async () => {
    const { store, gateway, operations } = serverIdSetup();
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      21,
      0,
      draft(),
      null,
    );
    const original = gateway.create.bind(gateway);
    vi.spyOn(gateway, "create").mockImplementation(async () => {
      expect(store.pending.get(pending.operationId)?.status).toBe("failed");
      return original();
    });
    const results = await Promise.all([
      operations.confirmCreate(pending.operationId, OWNER),
      operations.confirmCreate(pending.operationId, OWNER),
    ]);
    expect(results.map((result) => result.status)).toContain("created");
    expect(gateway.createCount).toBe(1);
  });

  it("asks about clashes before guarding or sending any creation", async () => {
    const { store, gateway, operations } = serverIdSetup();
    gateway.agenda = [
      {
        id: "busy",
        title: "Existing event",
        htmlLink: null,
        allDay: false,
        startDateTime: draft().startDateTime,
        endDateTime: draft().endDateTime,
      },
    ];
    const guard = vi.spyOn(store, "guardServerAssignedCreate");
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      22,
      0,
      draft(),
      null,
    );
    expect(
      await operations.confirmCreate(pending.operationId, OWNER),
    ).toMatchObject({ status: "conflict" });
    expect(guard).not.toHaveBeenCalled();
    expect(gateway.createCount).toBe(0);
    expect(
      await operations.confirmCreate(pending.operationId, OWNER, true),
    ).toMatchObject({ status: "created" });
    expect(gateway.createCount).toBe(1);
  });

  it("does not create when clash checks or guard persistence fail, and allows a safe pre-write retry", async () => {
    const { store, gateway, operations } = serverIdSetup();
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      23,
      0,
      draft(),
      null,
    );
    vi.spyOn(gateway, "listRange").mockRejectedValueOnce(
      new Error("Calendar unavailable"),
    );
    await expect(
      operations.confirmCreate(pending.operationId, OWNER),
    ).rejects.toThrow("Calendar unavailable");
    vi.spyOn(store, "guardServerAssignedCreate").mockRejectedValueOnce(
      new Error("Database unavailable"),
    );
    await expect(
      operations.confirmCreate(pending.operationId, OWNER),
    ).rejects.toThrow("Database unavailable");
    expect(gateway.createCount).toBe(0);
    expect(
      await operations.confirmCreate(pending.operationId, OWNER),
    ).toMatchObject({ status: "created" });
  });

  it("does not replay after Google may have created an event, including after preview expiry", async () => {
    const { store, gateway, operations, advance } = serverIdSetup();
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      24,
      0,
      draft(),
      null,
    );
    const original = gateway.create.bind(gateway);
    vi.spyOn(gateway, "create").mockImplementationOnce(async () => {
      await original();
      throw new Error("Response lost");
    });
    await expect(
      operations.confirmCreate(pending.operationId, OWNER),
    ).rejects.toThrow("Response lost");
    expect(store.pending.get(pending.operationId)?.status).toBe("failed");
    expect(
      await operations.confirmCreate(pending.operationId, OWNER),
    ).toMatchObject({ status: "uncertain" });
    advance(24 * 60 * 60_000);
    expect(
      await operations.confirmCreate(pending.operationId, OWNER),
    ).toMatchObject({ status: "uncertain" });
    expect(gateway.createCount).toBe(1);
    expect(
      await operations.confirmCreate(pending.operationId, "other-owner"),
    ).toMatchObject({ status: "invalid" });
  });

  it("does not replay after Google succeeds but the mapping cannot be saved", async () => {
    const { store, gateway, operations } = serverIdSetup();
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      25,
      0,
      draft(),
      null,
    );
    vi.spyOn(store, "upsertMapping").mockRejectedValueOnce(
      new Error("Database unavailable"),
    );
    await expect(
      operations.confirmCreate(pending.operationId, OWNER),
    ).rejects.toThrow("Database unavailable");
    expect(
      await operations.confirmCreate(pending.operationId, OWNER),
    ).toMatchObject({ status: "uncertain" });
    expect(gateway.createCount).toBe(1);
  });

  it("returns the saved mapping after a completion failure without another Google request", async () => {
    const { store, gateway, operations } = serverIdSetup();
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      26,
      0,
      draft(),
      null,
    );
    vi.spyOn(store, "completePending").mockRejectedValueOnce(
      new Error("Completion failed"),
    );
    await expect(
      operations.confirmCreate(pending.operationId, OWNER),
    ).rejects.toThrow("Completion failed");
    expect(
      await operations.confirmCreate(pending.operationId, OWNER),
    ).toMatchObject({
      status: "already-completed",
      mapping: { googleEventId: "google-id-1" },
    });
    expect(gateway.createCount).toBe(1);
  });
});

describe("calendar confirmation operations", () => {
  const clash: CalendarAgendaEvent = {
    id: "meeting",
    title: "Existing meeting",
    htmlLink: null,
    allDay: false,
    startDateTime: "2026-08-22T13:00:00+08:00",
    endDateTime: "2026-08-22T14:00:00+08:00",
  };

  it("checks on confirmation and creates nothing until the clash is explicitly accepted", async () => {
    const { store, gateway, operations } = setup();
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    // A clash that appeared after the original preview must still be caught.
    gateway.agenda = [clash];
    const result = await operations.confirmCreate(pending.operationId, OWNER);
    expect(result).toMatchObject({
      status: "conflict",
      operationId: pending.operationId,
    });
    expect(gateway.createCount).toBe(0);
    expect(store.pending.get(pending.operationId)?.status).toBe("pending");
    expect(
      await operations.confirmCreate(pending.operationId, OWNER, true),
    ).toMatchObject({ status: "created" });
    expect(
      await operations.confirmCreate(pending.operationId, OWNER, true),
    ).toMatchObject({ status: "already-completed" });
    expect(gateway.createCount).toBe(1);
  });

  it("allows cancellation after a clash without saving anything", async () => {
    const { gateway, operations } = setup();
    gateway.agenda = [clash];
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    await operations.confirmCreate(pending.operationId, OWNER);
    expect(await operations.cancel(pending.operationId, OWNER)).toBe(
      "cancelled",
    );
    expect(
      await operations.confirmCreate(pending.operationId, OWNER, true),
    ).toMatchObject({ status: "invalid" });
    expect(gateway.createCount).toBe(0);
  });

  it("checks updates, excludes the event itself, and requires consent for another clash", async () => {
    const { gateway, operations } = setup();
    const first = await operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    const created = await operations.confirmCreate(first.operationId, OWNER);
    if (created.status !== "created") throw new Error("Expected creation");
    gateway.agenda = [{ ...clash, id: created.mapping.googleEventId }, clash];
    const edit = await operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft("Updated"),
      created.mapping,
    );
    expect(
      await operations.confirmUpdate(edit.operationId, OWNER),
    ).toMatchObject({ status: "conflict" });
    expect(gateway.updateCount).toBe(0);
    expect(
      await operations.confirmUpdate(edit.operationId, OWNER, true),
    ).toMatchObject({ status: "updated" });
    expect(gateway.updateCount).toBe(1);
  });

  it("does not silently create when the calendar cannot be checked, and permits a retry", async () => {
    const { store, gateway, operations } = setup();
    const pending = await operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    const list = vi
      .spyOn(gateway, "listRange")
      .mockRejectedValueOnce(new Error("Unavailable"));
    await expect(
      operations.confirmCreate(pending.operationId, OWNER),
    ).rejects.toThrow("Unavailable");
    expect(gateway.createCount).toBe(0);
    expect(store.pending.get(pending.operationId)?.status).toBe("pending");
    list.mockRestore();
    expect(
      await operations.confirmCreate(pending.operationId, OWNER),
    ).toMatchObject({ status: "created" });
  });
  it("does not call Google before explicit confirmation", async () => {
    const subject = setup();
    await subject.operations.stageEvent(OWNER, "123", 10, 0, draft(), null);
    expect(subject.gateway.createCount).toBe(0);
  });

  it("creates exactly one event after confirmation", async () => {
    const subject = setup();
    const pending = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    expect(
      (await subject.operations.confirmCreate(pending.operationId, OWNER))
        .status,
    ).toBe("created");
    expect(subject.gateway.createCount).toBe(1);
  });

  it("keeps an all-day event's repeat through staging and creation", async () => {
    const subject = setup();
    const pending = await subject.operations.stageEvent(
      OWNER,
      "123",
      11,
      0,
      {
        ...draft("Mum's birthday"),
        startDateTime: "2027-08-19",
        endDateTime: "2027-08-20",
        allDay: true,
        repeat: "yearly",
      },
      null,
    );
    expect(pending.repeat).toBe("yearly");
    const result = await subject.operations.confirmCreate(
      pending.operationId,
      OWNER,
    );
    expect(result.status).toBe("created");
    if (result.status !== "created") return;
    expect(result.mapping).toMatchObject({
      startDateTime: "2027-08-19",
      endDateTime: "2027-08-20",
      repeat: "yearly",
    });
  });

  it("double-clicking Create event cannot create a duplicate", async () => {
    const subject = setup();
    const pending = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    const [first, second] = await Promise.all([
      subject.operations.confirmCreate(pending.operationId, OWNER),
      subject.operations.confirmCreate(pending.operationId, OWNER),
    ]);
    expect([first.status, second.status]).toContain("created");
    expect(subject.gateway.createCount).toBe(1);
  });

  it("a repeated Telegram callback returns the stored event", async () => {
    const subject = setup();
    const pending = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    await subject.operations.confirmCreate(pending.operationId, OWNER);
    expect(
      (await subject.operations.confirmCreate(pending.operationId, OWNER))
        .status,
    ).toBe("already-completed");
    expect(subject.gateway.createCount).toBe(1);
  });

  it("creates independent events for separate lines in one Telegram message", async () => {
    const subject = setup();
    const first = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft("First line"),
      null,
    );
    const second = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      2,
      draft("Third line"),
      null,
    );

    expect(
      (await subject.operations.confirmCreate(first.operationId, OWNER)).status,
    ).toBe("created");
    expect(
      (await subject.operations.confirmCreate(second.operationId, OWNER))
        .status,
    ).toBe("created");
    expect(subject.gateway.createCount).toBe(2);
    expect(
      (await subject.store.findMappingBySource(OWNER, "123", 10, 0))?.title,
    ).toBe("First line");
    expect(
      (await subject.store.findMappingBySource(OWNER, "123", 10, 2))?.title,
    ).toBe("Third line");
  });

  it("an edited source message patches the existing event", async () => {
    const subject = setup();
    const createPending = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    const created = await subject.operations.confirmCreate(
      createPending.operationId,
      OWNER,
    );
    if (!("mapping" in created)) throw new Error("Expected mapping");
    const updatePending = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft("Updated"),
      created.mapping,
    );
    expect(
      (await subject.operations.confirmUpdate(updatePending.operationId, OWNER))
        .status,
    ).toBe("updated");
    expect(subject.gateway.createCount).toBe(1);
    expect(subject.gateway.updateCount).toBe(1);
  });

  it("deletes the mapped event and updates local state", async () => {
    const subject = setup();
    const createPending = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    const created = await subject.operations.confirmCreate(
      createPending.operationId,
      OWNER,
    );
    if (!("mapping" in created)) throw new Error("Expected mapping");
    const deletion = await subject.operations.stageDelete(
      OWNER,
      created.mapping.actionToken,
    );
    if (!deletion) throw new Error("Expected deletion confirmation");
    expect(
      (await subject.operations.confirmDelete(deletion.operationId, OWNER))
        .status,
    ).toBe("deleted");
    expect(
      (await subject.store.findMappingById(created.mapping.id, OWNER))?.status,
    ).toBe("deleted");
  });

  it("treats repeated deletion safely", async () => {
    const subject = setup();
    const createPending = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    const created = await subject.operations.confirmCreate(
      createPending.operationId,
      OWNER,
    );
    if (!("mapping" in created)) throw new Error("Expected mapping");
    const deletion = await subject.operations.stageDelete(
      OWNER,
      created.mapping.actionToken,
    );
    if (!deletion) throw new Error("Expected deletion confirmation");
    await subject.operations.confirmDelete(deletion.operationId, OWNER);
    expect(
      (await subject.operations.confirmDelete(deletion.operationId, OWNER))
        .status,
    ).toBe("already-deleted");
    expect(subject.gateway.deleteCount).toBe(1);
  });

  it("rejects another Telegram owner and expired confirmations", async () => {
    const subject = setup();
    const pending = await subject.operations.stageEvent(
      OWNER,
      "123",
      10,
      0,
      draft(),
      null,
    );
    expect(
      (await subject.operations.confirmCreate(pending.operationId, "999"))
        .status,
    ).toBe("invalid");
    pending.expiresAt = new Date(NOW.getTime() - 1);
    expect(
      (await subject.operations.confirmCreate(pending.operationId, OWNER))
        .status,
    ).toBe("expired");
    expect(subject.gateway.createCount).toBe(0);
  });
});
