import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/db/client.js", () => ({ db: {} }));
const { rest, assistant } = vi.hoisted(() => {
  const gateway = () => ({
    listRange: vi.fn(),
    create: vi.fn().mockResolvedValue({ id: "created", htmlLink: null }),
  });
  return { rest: gateway(), assistant: gateway() };
});
vi.mock("../src/calendar/google.js", () => ({
  getCalendarGateway: async () => rest,
}));
vi.mock("../src/calendar/assistant-gateway.js", () => ({
  assistantCalendarGateway: async () => assistant,
}));
vi.mock("../src/calendar/config.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isCalendarConfigured: () => true,
}));

import { calendarActions } from "../src/web/calendar-actions.js";

const clash = {
  id: "dinner",
  title: "Dinner",
  htmlLink: null,
  allDay: false,
  startDateTime: "2026-12-09T19:00:00+08:00",
  endDateTime: "2026-12-09T23:00:00+08:00",
};
afterEach(() => vi.clearAllMocks());

describe("website calendar overlap confirmation", () => {
  it.each([false, true])(
    "checks the selected gateway, and waits for consent (assistant: %s)",
    async (viaAssistant) => {
      const gateway = viaAssistant ? assistant : rest;
      gateway.listRange.mockResolvedValue([clash]);
      const line = "20:00-21:00, Study, 09-12-2026";
      expect(await calendarActions.addEvent(line, viaAssistant)).toMatchObject({
        ok: false,
        needsConfirmation: true,
        message: expect.stringContaining("Dinner"),
      });
      expect(gateway.create).not.toHaveBeenCalled();
      expect(
        await calendarActions.addEvent(line, viaAssistant, true),
      ).toMatchObject({ ok: true });
      expect(gateway.create).toHaveBeenCalledTimes(1);
    },
  );

  it("adds an event normally when nothing overlaps", async () => {
    rest.listRange.mockResolvedValue([]);
    expect(
      await calendarActions.addEvent("20:00-21:00, Study, 09-12-2026"),
    ).toMatchObject({ ok: true });
    expect(rest.create).toHaveBeenCalledTimes(1);
  });

  it("does not create an event if checking the calendar fails", async () => {
    rest.listRange.mockRejectedValue(new Error("Unavailable"));
    await expect(
      calendarActions.addEvent("20:00-21:00, Study, 09-12-2026"),
    ).rejects.toThrow("Unavailable");
    expect(rest.create).not.toHaveBeenCalled();
  });
});
