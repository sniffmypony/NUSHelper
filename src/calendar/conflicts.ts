import { DateTime } from "luxon";
import { FIXED_TIME_ZONE } from "./config.js";
import { formatCalendarAgendaEvent } from "./agenda.js";
import { formatCalendarEvent, type ParsedCalendarEvent } from "./parser.js";
import type { CalendarAgendaEvent, CalendarGateway } from "./types.js";

// Existing recurring events are expanded by both gateways. For a new
// unbounded repeat, check its first twelve months and say so in the warning.
export async function findCalendarConflicts(
  gateway: Pick<CalendarGateway, "listRange">,
  event: ParsedCalendarEvent,
  excludeId?: string,
): Promise<CalendarAgendaEvent[]> {
  const start = DateTime.fromISO(event.startDateTime, {
    zone: FIXED_TIME_ZONE,
  });
  const end = DateTime.fromISO(event.endDateTime, { zone: FIXED_TIME_ZONE });
  const until = event.repeat ? start.plus({ years: 1 }) : end;
  const existing = await gateway.listRange(
    start.toISO()!,
    (event.repeat ? until.plus(end.diff(start)) : until).toISO()!,
  );
  const intervals: Array<[number, number]> = [];
  for (let day = start; day < until; day = day.plus({ days: 1 })) {
    const matches = !event.repeat
      ? day.equals(start)
      : event.repeat === "daily" ||
        (event.repeat === "weekdays" && day.weekday <= 5) ||
        (event.repeat === "weekly" && day.weekday === start.weekday) ||
        (event.repeat === "monthly" && day.day === start.day) ||
        (event.repeat === "yearly" &&
          day.month === start.month &&
          day.day === start.day);
    if (matches)
      intervals.push([
        day.toMillis(),
        day.toMillis() + end.diff(start).milliseconds,
      ]);
    if (!event.repeat) break;
  }
  return existing.filter((item) => {
    if (
      item.busy === false ||
      item.id === excludeId ||
      (excludeId && item.recurringEventId === excludeId)
    )
      return false;
    const from = DateTime.fromISO(
      item.allDay ? item.startDate : item.startDateTime,
      { zone: FIXED_TIME_ZONE },
    ).toMillis();
    const to = DateTime.fromISO(item.allDay ? item.endDate : item.endDateTime, {
      zone: FIXED_TIME_ZONE,
    }).toMillis();
    return intervals.some(([a, b]) => from < b && to > a);
  });
}

export function conflictMessage(
  event: ParsedCalendarEvent,
  conflicts: CalendarAgendaEvent[],
  action: "Create" | "Update" = "Create",
): string {
  const when = formatCalendarEvent(event);
  return [
    "⚠️ This event overlaps existing calendar events.",
    "",
    `New: ${event.title}`,
    `Date: ${when.date}`,
    `Time: ${when.time}`,
    "",
    "Existing:",
    ...conflicts.slice(0, 6).map(formatCalendarAgendaEvent),
    ...(conflicts.length > 6
      ? [`And ${conflicts.length - 6} more overlapping events.`]
      : []),
    ...(event.repeat ? ["Repeating event: checked the first 12 months."] : []),
    "",
    `${action} anyway?`,
  ].join("\n");
}
