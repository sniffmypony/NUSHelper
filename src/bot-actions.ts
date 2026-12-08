import { and, asc, eq, gt } from "drizzle-orm";
import { DateTime } from "luxon";
import { db } from "./db/client.js";
import { reminders, tasks, todos } from "./db/schema.js";
import {
  SINGAPORE_TIME_ZONE,
  isValidIsoDate,
  todayInSingapore,
} from "./dates.js";
import {
  breakdownRangeProblem,
  formatDailyBreakdown,
  formatMonthlyReport,
  formatWeeklyReport,
  monthPeriodFor,
  weekPeriodFor,
  formatCurrency,
  formatLongDate,
} from "./expenditure.js";
import { expenditureStore } from "./expenditure-store.js";
import type { ParsedReminderCommand } from "./message-lines.js";
import {
  formatReminderWhen,
  reminderProblemMessage,
  scheduleReminder,
  scheduleSnooze,
} from "./reminders.js";
import { reminderStore } from "./reminder-store.js";
import {
  formatTaskItem,
  formatTodoItem,
  isTaskDueOn,
  type TaskListItem,
} from "./task-todo.js";

// The bodies of the task, to-do, reminder and expenditure commands. Both the
// slash commands and the AI assistant's tools call these, so validation,
// storage and confirmations are identical whichever way a request arrives.

// label names the item on its Undo button.
export type ActionResult = { message: string; id?: number; label?: string };

// Pulls "#MODULE" and "@YYYY-MM-DD" out of free text, whatever order they're typed in.
export function parseTaskInput(input: string):
  | {
      description: string;
      module: string | null;
      dueDate: string | null;
      error?: never;
    }
  | { error: string; description?: never; module?: never; dueDate?: never } {
  let text = input;
  const dueMatch = text.match(/@(\d{4}-\d{2}-\d{2})/);
  const moduleMatch = text.match(/#(\w+)/);

  if (dueMatch && !isValidIsoDate(dueMatch[1])) {
    return {
      error: `Invalid due date: ${dueMatch[1]}. Use a real date in YYYY-MM-DD format.`,
    };
  }

  if (dueMatch) text = text.replace(dueMatch[0], "");
  if (moduleMatch) text = text.replace(moduleMatch[0], "");

  return {
    description: text.trim(),
    module: moduleMatch ? moduleMatch[1].toUpperCase() : null,
    dueDate: dueMatch ? dueMatch[1] : null,
  };
}

export async function addTask(input: string): Promise<ActionResult> {
  const parsed = parseTaskInput(input);
  if (parsed.error) return { message: parsed.error };

  const { description, module, dueDate } = parsed;
  if (!description) return { message: "Task needs a description." };

  const dueToday = isTaskDueOn(dueDate, todayInSingapore());
  const row = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(tasks)
      .values({ description, module, dueDate })
      .returning({ id: tasks.id });

    if (dueToday) {
      await tx
        .insert(todos)
        .values({ description, taskId: created.id })
        .onConflictDoNothing({ target: todos.taskId });
    }

    return created;
  });

  return {
    id: row.id,
    label: description,
    message:
      `Added: ${description}${module ? ` [${module}]` : ""}${dueDate ? ` — due ${dueDate}` : ""}` +
      (dueToday ? "\nAlso added to today's to-do list." : ""),
  };
}

const TASK_NOT_FOUND =
  "That task wasn't found. It may already be done or deleted.";

export async function completeTask(id: number): Promise<string> {
  const updated = await db.transaction(async (tx) => {
    const rows = await tx
      .update(tasks)
      .set({ done: true })
      .where(eq(tasks.id, id))
      .returning({ description: tasks.description });

    if (rows.length > 0) {
      await tx.delete(todos).where(eq(todos.taskId, id));
    }

    return rows;
  });
  if (updated.length === 0) return TASK_NOT_FOUND;
  return `Marked done ✅ ${updated[0].description}`;
}

export async function removeTask(id: number): Promise<string> {
  const deleted = await db
    .delete(tasks)
    .where(eq(tasks.id, id))
    .returning({ description: tasks.description });
  if (deleted.length === 0) return TASK_NOT_FOUND;
  return `Removed task: ${deleted[0].description}`;
}

export async function findTask(
  id: number,
): Promise<{ id: number; description: string } | null> {
  const [row] = await db
    .select({ id: tasks.id, description: tasks.description })
    .from(tasks)
    .where(eq(tasks.id, id))
    .limit(1);
  return row ?? null;
}

export async function openTasks(): Promise<TaskListItem[]> {
  return db
    .select({
      id: tasks.id,
      description: tasks.description,
      module: tasks.module,
      dueDate: tasks.dueDate,
    })
    .from(tasks)
    .where(eq(tasks.done, false))
    .orderBy(asc(tasks.dueDate), asc(tasks.id));
}

// withId is for the assistant, which needs ids for its tools.
export async function listOpenTasks(withId = false): Promise<string> {
  const open = await openTasks();
  if (open.length === 0) return "Nothing on your list 🎉";
  return open.map((task) => formatTaskItem(task, withId)).join("\n");
}

export async function addTodo(description: string): Promise<ActionResult> {
  const [row] = await db
    .insert(todos)
    .values({ description })
    .returning({ id: todos.id });
  return {
    id: row.id,
    label: description,
    message: `Added to today's list: ${description}`,
  };
}

export async function findTodo(
  id: number,
): Promise<{ id: number; description: string } | null> {
  const [row] = await db
    .select({ id: todos.id, description: todos.description })
    .from(todos)
    .where(eq(todos.id, id))
    .limit(1);
  return row ?? null;
}

export async function deleteTodo(id: number): Promise<string> {
  const deleted = await db
    .delete(todos)
    .where(eq(todos.id, id))
    .returning({ description: todos.description });
  if (deleted.length === 0) {
    return "That to-do wasn't found. It may already be deleted or cleared.";
  }
  return `Removed to-do: ${deleted[0].description}`;
}

export async function listTodayTodos(withId = false): Promise<string> {
  const items = await db.select().from(todos).orderBy(asc(todos.id));
  if (items.length === 0) return "Today's list is empty.";
  return items.map((item) => formatTodoItem(item, withId)).join("\n");
}

// A result with no id means nothing was set; the message says why (the time
// has passed, the date is not real, or it is more than a year ahead).
export async function addReminder(
  command: ParsedReminderCommand,
  source: {
    ownerId: string;
    chatId: string;
    sourceMessageId: number;
    sourceLine: number;
  },
  now = new Date(),
): Promise<ActionResult> {
  const result = scheduleReminder(command, now);
  if (!result.ok) {
    return { message: reminderProblemMessage(result.problem, command) };
  }

  const { schedule } = result;
  const reminder = await reminderStore.create({
    ...source,
    description: command.description,
    scheduledAt: schedule.scheduledAt,
    expiresAt: schedule.expiresAt,
  });
  const when =
    schedule.displayDay === "today"
      ? `${schedule.displayTime} today`
      : `${schedule.displayDay}, ${schedule.displayTime}`;
  return {
    id: reminder.id,
    label: `${formatReminderWhen(schedule.scheduledAt, now)} ${command.description}`,
    message: `Reminder set for ${when}: ${command.description}`,
  };
}

// Sends a reminder that has just fired again, the given minutes from now.
// The fired message's id keeps a double tap from snoozing twice.
export async function snoozeReminder(
  id: number,
  ownerId: string,
  minutes: number,
  firedMessageId: number,
  now = new Date(),
): Promise<string> {
  const [row] = await db
    .select()
    .from(reminders)
    .where(and(eq(reminders.id, id), eq(reminders.ownerId, ownerId)))
    .limit(1);
  if (!row) return "That reminder is no longer available.";

  const schedule = scheduleSnooze(minutes, now);
  const snoozed = await reminderStore.create({
    ownerId,
    chatId: row.chatId,
    sourceMessageId: firedMessageId,
    sourceLine: minutes,
    description: row.description,
    scheduledAt: schedule.scheduledAt,
    expiresAt: schedule.expiresAt,
  });
  return `Snoozed to ${formatReminderWhen(snoozed.scheduledAt, now)}: ${row.description}`;
}

export async function listPendingReminders(
  ownerId: string,
  now = new Date(),
  withId = false,
): Promise<string> {
  const rows = await db
    .select()
    .from(reminders)
    .where(
      and(
        eq(reminders.ownerId, ownerId),
        eq(reminders.status, "pending"),
        gt(reminders.expiresAt, now),
      ),
    )
    .orderBy(asc(reminders.scheduledAt));
  if (rows.length === 0) return "No reminders are waiting to be sent.";
  return rows
    .map(
      (row) =>
        `• ${formatReminderWhen(row.scheduledAt, now)} ${row.description}${withId ? ` (reminder_id ${row.id})` : ""}`,
    )
    .join("\n");
}

export async function findPendingReminder(
  id: number,
  ownerId: string,
): Promise<{ id: number; description: string; time: string } | null> {
  const [row] = await db
    .select()
    .from(reminders)
    .where(
      and(
        eq(reminders.id, id),
        eq(reminders.ownerId, ownerId),
        eq(reminders.status, "pending"),
      ),
    )
    .limit(1);
  return row
    ? {
        id: row.id,
        description: row.description,
        time: formatReminderWhen(row.scheduledAt),
      }
    : null;
}

// Only a reminder that has not started sending can be cancelled.
export async function cancelReminder(
  id: number,
  ownerId: string,
): Promise<string> {
  const deleted = await db
    .delete(reminders)
    .where(
      and(
        eq(reminders.id, id),
        eq(reminders.ownerId, ownerId),
        eq(reminders.status, "pending"),
      ),
    )
    .returning({ description: reminders.description });
  if (deleted.length === 0) {
    return "That reminder wasn't found or has already been sent.";
  }
  return `Cancelled reminder: ${deleted[0].description}`;
}

export async function expenditureBreakdown(
  start: string,
  end: string,
): Promise<string> {
  const period = { start, end };
  const problem = breakdownRangeProblem(period);
  if (problem) return problem;
  const days = await expenditureStore.daysInRange(start, end);
  return formatDailyBreakdown(days, period);
}

export async function expenditureEntries(
  date: string,
  ownerId: string,
): Promise<string> {
  if (!isValidIsoDate(date)) return "Error: use a real date.";
  const rows = await expenditureStore.entriesForDate(ownerId, date);
  const [day] = await expenditureStore.daysInRange(date, date);
  const lines = [
    `Saved spending entries — ${formatLongDate(date)}`,
    `Day total: ${day ? formatCurrency(day.totalCents) : "no entry"}`,
    "",
  ];
  for (const row of rows.slice(0, 100)) {
    const when = DateTime.fromJSDate(row.createdAt)
      .setZone(SINGAPORE_TIME_ZONE)
      .toFormat("d LLL yyyy, HH:mm");
    const label = row.merchant
      ? `${row.source === "email" ? "Bank payment" : "Apple Pay"} to ${row.merchant}`
      : row.kind === "applepay"
        ? "Payment"
        : "Manual adjustment";
    lines.push(
      `• ${label}: ${row.kind === "remove" ? "−" : "+"}${formatCurrency(row.amountCents)} (logged ${when})`,
    );
  }
  if (!rows.length) lines.push("No saved adjustment details for this date.");
  if (rows.length > 100) lines.push("Showing the first 100 entries.");
  const net = rows.reduce(
    (sum, r) => sum + (r.kind === "remove" ? -r.amountCents : r.amountCents),
    0,
  );
  if (day && rows.length <= 100 && net !== day.totalCents)
    lines.push(
      "The saved adjustments do not fully explain this total; the remaining detail is unavailable.",
    );
  lines.push(
    "Manual entries retain the summed amount per message, not the original individual numbers or purchase descriptions. Payment names are shown only when saved.",
  );
  return lines.join("\n");
}

// Weekly reports cover Monday–Sunday plus the month-to-date total; monthly
// reports match "<month> <year> expenditure".
export async function expenditureReport(
  period: "week" | "month",
  date = todayInSingapore(),
): Promise<string> {
  if (period === "month") {
    const range = monthPeriodFor(date);
    const days = await expenditureStore.daysInRange(range.start, range.end);
    if (days.length === 0) {
      const label = DateTime.fromISO(date, {
        zone: SINGAPORE_TIME_ZONE,
      }).toFormat("LLLL yyyy");
      return `No expenditure data is stored for ${label}.`;
    }
    return formatMonthlyReport(days, range, false, true);
  }

  const range = weekPeriodFor(date);
  const monthStart = DateTime.fromISO(range.end, { zone: SINGAPORE_TIME_ZONE })
    .startOf("month")
    .toISODate()!;
  const start = monthStart < range.start ? monthStart : range.start;
  const days = await expenditureStore.daysInRange(start, range.end);
  return formatWeeklyReport(days, range);
}
