import { describe, expect, it, vi } from "vitest";
import { findCalendarConflicts } from "../src/calendar/conflicts.js";
import { parseCalendarEventMessage } from "../src/calendar/parser.js";
import type { CalendarAgendaEvent } from "../src/calendar/types.js";

function draft(line = "14:00-16:00, New event, 09-12-2026") {
  const parsed = parseCalendarEventMessage(line);
  if (!parsed.ok) throw new Error("Invalid fixture");
  return parsed.event;
}

function timed(id: string, start: string, end: string): CalendarAgendaEvent {
  return {
    id,
    title: id,
    htmlLink: null,
    allDay: false,
    startDateTime: start,
    endDateTime: end,
  };
}

describe("calendar overlap detection", () => {
  it("finds partial overlaps and containing events, but not adjacent or free events", async () => {
    const items = [
      timed("before", "2026-12-09T13:00:00+08:00", "2026-12-09T14:00:00+08:00"),
      timed("after", "2026-12-09T16:00:00+08:00", "2026-12-09T17:00:00+08:00"),
      timed(
        "overlap",
        "2026-12-09T15:00:00+08:00",
        "2026-12-09T17:00:00+08:00",
      ),
      timed(
        "contains",
        "2026-12-09T13:00:00+08:00",
        "2026-12-09T17:00:00+08:00",
      ),
      {
        ...timed(
          "free",
          "2026-12-09T14:00:00+08:00",
          "2026-12-09T16:00:00+08:00",
        ),
        busy: false,
      },
      {
        id: "birthday",
        title: "Birthday",
        htmlLink: null,
        allDay: true as const,
        startDate: "2026-12-09",
        endDate: "2026-12-10",
        busy: false,
      },
    ];
    expect(
      (
        await findCalendarConflicts({ listRange: async () => items }, draft())
      ).map((e) => e.id),
    ).toEqual(["overlap", "contains"]);
  });

  it("uses Singapore midnight and the exclusive end of all-day events", async () => {
    const listRange = vi.fn(async () => [
      timed("previous", "2026-12-08T15:00:00Z", "2026-12-08T16:00:00Z"),
      timed("inside", "2026-12-08T16:00:00Z", "2026-12-08T17:00:00Z"),
      timed("next", "2026-12-09T16:00:00Z", "2026-12-09T17:00:00Z"),
    ]);
    expect(
      (
        await findCalendarConflicts(
          { listRange },
          draft("all day, Trip, 09-12-2026"),
        )
      ).map((e) => e.id),
    ).toEqual(["inside"]);
    expect(listRange).toHaveBeenCalledWith(
      "2026-12-09T00:00:00.000+08:00",
      "2026-12-10T00:00:00.000+08:00",
    );
  });

  it("excludes the series being updated, including its expanded instances", async () => {
    const items = [
      {
        ...timed(
          "series_instance",
          "2026-12-09T14:00:00+08:00",
          "2026-12-09T16:00:00+08:00",
        ),
        recurringEventId: "series",
      },
    ];
    expect(
      await findCalendarConflicts(
        { listRange: async () => items },
        draft(),
        "series",
      ),
    ).toEqual([]);
  });

  it("checks later occurrences of a new repeat, skipping invalid monthly dates", async () => {
    const items = [
      timed("feb28", "2027-02-28T14:00:00+08:00", "2027-02-28T15:00:00+08:00"),
      timed("mar31", "2027-03-31T14:00:00+08:00", "2027-03-31T15:00:00+08:00"),
    ];
    expect(
      (
        await findCalendarConflicts(
          { listRange: async () => items },
          draft("14:00-16:00, Monthly, 31-01-2027, monthly"),
        )
      ).map((e) => e.id),
    ).toEqual(["mar31"]);
  });

  it("does not mistake an event between weekly occurrences for a clash", async () => {
    const items = [
      timed(
        "nextday",
        "2026-12-10T14:00:00+08:00",
        "2026-12-10T15:00:00+08:00",
      ),
      timed(
        "nextweek",
        "2026-12-16T14:00:00+08:00",
        "2026-12-16T15:00:00+08:00",
      ),
    ];
    expect(
      (
        await findCalendarConflicts(
          { listRange: async () => items },
          draft("14:00-16:00, Weekly, 09-12-2026, weekly"),
        )
      ).map((e) => e.id),
    ).toEqual(["nextweek"]);
  });
});
