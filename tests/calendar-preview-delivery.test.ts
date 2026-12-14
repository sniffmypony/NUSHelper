import type { ChatCompletion } from "openai/resources/chat/completions";
import type { Context } from "telegraf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NewPendingCalendarEvent,
  PendingCalendarEvent,
} from "../src/calendar/types.js";

const state = vi.hoisted(() => ({
  rows: [] as PendingCalendarEvent[],
  assistant: vi.fn(),
  rest: vi.fn(),
  create: vi.fn(),
}));

vi.mock("../src/calendar/store.js", () => ({
  calendarStore: {
    findMappingBySource: vi.fn(async () => null),
    invalidatePendingForSource: vi.fn(
      async (owner: string, chat: string, message: number, line: number) => {
        for (const row of state.rows)
          if (
            row.ownerId === owner &&
            row.chatId === chat &&
            row.messageId === message &&
            row.sourceLine === line &&
            row.status === "pending"
          )
            row.status = "cancelled";
      },
    ),
    createPending: vi.fn(async (entry: NewPendingCalendarEvent) => {
      const row: PendingCalendarEvent = {
        ...entry,
        status: "pending",
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      state.rows.push(row);
      return row;
    }),
  },
}));
vi.mock("../src/calendar/assistant-gateway.js", () => ({
  assistantCalendarGateway: state.assistant,
}));
vi.mock("../src/calendar/google.js", () => ({
  getCalendarGateway: state.rest,
  calendarErrorMessage: () => "Calendar error",
}));

import { runAssistant } from "../src/assistant/agent.js";
import type { BotActions } from "../src/assistant/bot-tools.js";
import { AssistantToolbox } from "../src/assistant/tools.js";
import { stageCalendarMessage } from "../src/calendar/handlers.js";
import { replaceSettingOverrides } from "../src/setting-overrides.js";

const plans = (updated: boolean) => [
  {
    title: "Dune at Waterway Point",
    date: "21-12-2026",
    time_range: updated ? "14:00-17:30" : "14:00-17:00",
  },
  {
    title: "Sending Aoyan off",
    date: "22-12-2026",
    time_range: updated ? "20:00-22:30" : "20:00-23:00",
  },
  {
    title: "Karaoke with Mitch and Loo",
    date: "23-12-2026",
    time_range: "18:00-22:00",
  },
  { title: "Meeting Pinxin", date: "24-12-2026", time_range: "12:00-18:00" },
];
const summary = () =>
  ({
    choices: [
      {
        message: {
          role: "assistant",
          content: "Previews ready — press Create on each.",
        },
      },
    ],
  }) as unknown as ChatCompletion;

function context() {
  const reply = vi.fn(async () => ({}));
  return { ctx: { chat: { id: 123 }, reply } as unknown as Context, reply };
}

beforeEach(() => {
  state.rows.length = 0;
  vi.clearAllMocks();
  vi.stubEnv("GOOGLE_CALENDAR_ID", "");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T04:00:00Z"));
  replaceSettingOverrides(
    new Map([["GOOGLE_CALENDAR_ID", "owner@example.com"]]),
  );
  state.assistant.mockResolvedValue({
    createIdMode: "server",
    create: state.create,
  });
  state.rest.mockResolvedValue({
    createIdMode: "client",
    create: state.create,
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  replaceSettingOverrides(new Map());
});

describe("calendar preview delivery", () => {
  it("resending four events after expiry sends four fresh Create/Cancel keyboards with the changed times", async () => {
    const { ctx, reply } = context();
    const previous: Array<{
      role: "user" | "assistant";
      content: string;
      toolContext?: string;
    }> = [];
    for (const updated of [false, true]) {
      if (updated) vi.setSystemTime(new Date("2026-12-14T04:16:00Z"));
      let line = 0;
      const messageId = updated ? 202 : 101;
      const toolbox = new AssistantToolbox(
        undefined,
        { sendDocuments: vi.fn(), setUploading: vi.fn() },
        () => new Date(),
        {
          stageCalendarEvent: (text: string) =>
            stageCalendarMessage(
              ctx,
              text,
              messageId,
              line++,
              "owner",
              false,
              true,
            ),
        } as BotActions,
      );
      const tools = {
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: plans(updated).map((event, index) => ({
                id: `event${index}`,
                type: "function",
                function: {
                  name: "create_calendar_event",
                  arguments: JSON.stringify(event),
                },
              })),
            },
          },
        ],
      } as unknown as ChatCompletion;
      const create = vi
        .fn()
        .mockResolvedValueOnce(summary())
        .mockResolvedValueOnce(tools)
        .mockResolvedValueOnce(summary());
      const userText =
        plans(updated)
          .map((event) => `${event.date}, ${event.time_range}: ${event.title}`)
          .join("\n") + "\ncreate these events";
      const result = await runAssistant({
        create,
        execute: (name, args) => toolbox.execute(name, args),
        model: "test",
        history: previous,
        userText,
        now: new Date(),
        features: { canvas: false, calendar: true },
      });
      previous.push(
        { role: "user", content: userText },
        {
          role: "assistant",
          content: result.reply,
          toolContext: result.toolContext,
        },
      );
      expect(create).toHaveBeenCalledTimes(3);
    }
    expect(reply).toHaveBeenCalledTimes(8);
    const ids = reply.mock.calls.map((call) => {
      const extra = (
        call as unknown as [
          string,
          {
            reply_markup: {
              inline_keyboard: Array<
                Array<{ text: string; callback_data: string }>
              >;
            };
          },
        ]
      )[1];
      const [create, cancel] = extra.reply_markup.inline_keyboard[0];
      expect(create.text).toBe("Create event");
      expect(create.callback_data).toMatch(/^cal:acreate:/);
      const id = create.callback_data.split(":")[2];
      expect(cancel.callback_data).toBe(`cal:cancel:${id}`);
      return id;
    });
    expect(new Set(ids).size).toBe(8);
    const now = Date.now();
    expect(
      state.rows.slice(0, 4).every((row) => row.expiresAt.getTime() < now),
    ).toBe(true);
    expect(
      state.rows
        .slice(4)
        .every(
          (row) =>
            row.messageId === 202 &&
            row.expiresAt.getTime() - now === 15 * 60_000 &&
            row.googleEventId === null,
        ),
    ).toBe(true);
    expect(state.rows[4].endDateTime).toContain("17:30");
    expect(state.rows[5].endDateTime).toContain("22:30");
    expect(state.rest).not.toHaveBeenCalled();
    expect(state.create).not.toHaveBeenCalled();
  });

  it("does not return a successful preview result when Telegram delivery fails", async () => {
    const { ctx, reply } = context();
    reply.mockRejectedValueOnce(new Error("Telegram unavailable"));
    await expect(
      stageCalendarMessage(
        ctx,
        "14:00-17:30, Dune, 21-12-2026",
        303,
        0,
        "owner",
        false,
        true,
      ),
    ).rejects.toThrow("Telegram unavailable");
    expect(state.create).not.toHaveBeenCalled();
  });

  it("does not report buttons sent when Calendar is off, while typed input stays handled", async () => {
    replaceSettingOverrides(new Map());
    const { ctx } = context();
    expect(
      await stageCalendarMessage(
        ctx,
        "14:00-17:30, Dune, 21-12-2026",
        304,
        0,
        "owner",
        false,
        true,
      ),
    ).toBe(false);
    expect(
      await stageCalendarMessage(
        ctx,
        "14:00-17:30, Dune, 21-12-2026",
        305,
        0,
        "owner",
        false,
        false,
      ),
    ).toBe(true);
    expect(state.rows).toHaveLength(0);
  });
});
