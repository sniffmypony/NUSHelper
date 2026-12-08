import { DateTime } from "luxon";
import { SINGAPORE_TIME_ZONE, todayInSingapore } from "../dates.js";
import { formatCurrency, formatLongDate } from "../expenditure.js";
import type { SendTelegramMessageOptions } from "../telegram.js";
import {
  cleanField,
  describePayment,
  parseApplePayAmount,
  paymentFields,
  paymentTime,
} from "./payments.js";
import type { ApplePayPayment, ApplePayStore } from "./store.js";

// What happens when the iPhone reports an Apple Pay payment, and the
// Telegram side of it (Undo, the S$ amount of a foreign payment).

// The same payment sent twice within this long is counted once.
export const DUPLICATE_WINDOW_MS = 2 * 60_000;
// A leaked key can't flood the records.
export const MAX_PAYMENTS_PER_DAY = 100;
// How long a plain amount on Telegram counts as a foreign payment's S$ amount.
export const SGD_REPLY_WINDOW_MS = 30 * 60_000;

export type Send = (
  text: string,
  options?: SendTelegramMessageOptions,
) => Promise<void>;

export interface ReceiveDeps {
  store: ApplePayStore;
  send: Send;
  ownerId: string;
  now: Date;
}

// The reply to the phone: an HTTP status and one line for its notification.
export type Received = { status: number; text: string };

export function undoKeyboard(id: number) {
  return {
    inline_keyboard: [[{ text: "Undo", callback_data: `ap:undo:${id}` }]],
  };
}

export function sgdKeyboard(id: number) {
  return {
    inline_keyboard: [
      [
        { text: "Enter S$ amount", callback_data: `ap:sgd:${id}` },
        { text: "Skip", callback_data: `ap:skip:${id}` },
      ],
    ],
  };
}

export async function receivePayment(
  body: unknown,
  deps: ReceiveDeps,
): Promise<Received> {
  const fields = (body ?? {}) as Record<string, unknown>;
  const amountText = cleanField(
    typeof fields.amount === "number" ? String(fields.amount) : fields.amount,
    40,
  );
  const merchant = cleanField(fields.merchant, 120);
  const card = cleanField(fields.card, 80);
  const amount = parseApplePayAmount(amountText);
  if (!amount) {
    return {
      status: 400,
      text: amountText
        ? `NUSHelper couldn't read the amount "${amountText}".`
        : "NUSHelper got no amount.",
    };
  }

  const { store, send, ownerId, now } = deps;
  const spendDate = DateTime.fromJSDate(now)
    .setZone(SINGAPORE_TIME_ZONE)
    .toISODate()!;
  if ((await store.countOn(spendDate)) >= MAX_PAYMENTS_PER_DAY) {
    return { status: 429, text: "NUSHelper: too many payments today." };
  }
  const duplicate = await store.recentDuplicate(
    { amountText, merchant, card },
    new Date(now.getTime() - DUPLICATE_WINDOW_MS),
  );
  if (duplicate) {
    return { status: 200, text: "NUSHelper already has this payment." };
  }

  const { payment, dayTotalCents } = await store.record(
    {
      receivedAt: now,
      spendDate,
      amountCents: amount.cents,
      amountText,
      currency: amount.currency,
      merchant,
      card,
      sgdRequestedUntil:
        amount.cents === null
          ? new Date(now.getTime() + SGD_REPLY_WINDOW_MS)
          : null,
    },
    ownerId,
  );

  const what = describePayment(payment);
  const fieldsText = paymentFields(payment);
  const notification = [
    `Apple Pay: ${fieldsText[0].replace(/^Amount: /, "")}`,
    ...fieldsText.slice(1),
    `Time: ${paymentTime(now)}`,
  ];
  // The payment is saved either way; a failed Telegram message only means
  // no Undo button this time (the website has one too).
  try {
    if (dayTotalCents !== null) {
      await send(
        [
          ...notification,
          "Status: Counted as spending",
          `Today's total: ${formatCurrency(dayTotalCents)}`,
        ].join("\n"),
        {
          replyMarkup: undoKeyboard(payment.id),
        },
      );
    } else {
      await send(
        [
          ...notification,
          "Status: Awaiting SGD amount",
          "How much was paid in SGD? Send the amount within 30 minutes, or tap a button.",
        ].join("\n"),
        { replyMarkup: sgdKeyboard(payment.id) },
      );
    }
  } catch (error) {
    const type = error instanceof Error ? error.name : typeof error;
    console.error(`Apple Pay Telegram message failed (${type})`);
  }

  return dayTotalCents !== null
    ? {
        status: 200,
        text: `Logged ${what}. Today: ${formatCurrency(dayTotalCents)}`,
      }
    : {
        status: 200,
        text: `Logged ${what}. Send the S$ amount on Telegram.`,
      };
}

// ---- Telegram buttons and replies -------------------------------------------

export async function undoPayment(
  store: ApplePayStore,
  id: number,
  ownerId: string,
): Promise<string> {
  const result = await store.undo(id, ownerId);
  if (!result) return "That payment was already undone.";
  return [
    "Payment undone",
    ...paymentFields(result.payment),
    `Spending date: ${formatLongDate(result.payment.spendDate)}`,
    `Updated day total: ${formatCurrency(result.dayTotalCents)}`,
  ].join("\n");
}

export async function skipPayment(
  store: ApplePayStore,
  id: number,
): Promise<string> {
  const payment = await store.skip(id);
  return payment
    ? [
        "Payment skipped",
        ...paymentFields(payment),
        "Status: Not counted as spending",
      ].join("\n")
    : "That payment was already handled.";
}

export async function askForSgd(
  store: ApplePayStore,
  id: number,
  now: Date,
): Promise<string> {
  const payment = await store.requestSgd(
    id,
    new Date(now.getTime() + SGD_REPLY_WINDOW_MS),
  );
  return payment
    ? [
        "Edit payment amount",
        ...paymentFields(payment),
        "Send the SGD amount within 30 minutes.",
      ].join("\n")
    : "That payment was already handled.";
}

// A plain amount on Telegram while a foreign payment waits for its S$
// amount. Null when no payment is waiting (the amount is then ordinary
// spending, as before).
export async function applySgdReply(
  store: ApplePayStore,
  cents: number,
  ownerId: string,
  now: Date,
): Promise<string | null> {
  const waiting: ApplePayPayment | null = await store.awaitingSgd(now);
  if (!waiting) return null;
  const result = await store.convert(waiting.id, cents, ownerId);
  if (!result) return null;
  return [
    "Payment counted",
    ...(waiting.merchant ? [`Paid to: ${waiting.merchant}`] : []),
    `Original amount: ${waiting.amountText}`,
    `Amount counted: ${formatCurrency(cents)}`,
    dayLine(
      result.payment.spendDate,
      result.dayTotalCents,
      todayInSingapore(now),
    ),
  ].join("\n");
}

// "Count it" on a bank payment that was waiting for an answer.
export async function countPayment(
  store: ApplePayStore,
  id: number,
  ownerId: string,
  now = new Date(),
): Promise<string> {
  const result = await store.confirm(id, ownerId);
  if (!result) return "That payment was already handled.";
  return [
    "Payment counted",
    ...paymentFields(result.payment),
    `Spending date: ${formatLongDate(result.payment.spendDate)}`,
    dayLine(
      result.payment.spendDate,
      result.dayTotalCents,
      todayInSingapore(now),
    ),
  ].join("\n");
}

// "Today: S$23.40", or "Total for 15 Nov: S$927.40" for an earlier day.
export function dayLine(
  spendDate: string,
  cents: number,
  today = todayInSingapore(),
): string {
  const label =
    spendDate === today
      ? "Today's total"
      : `Total for ${formatLongDate(spendDate)}`;
  return `${label}: ${formatCurrency(cents)}`;
}

// The 11:30pm message (and the 1am reminder) when payments were recorded
// automatically that day (Apple Pay, or bank emails you counted): only the
// rest needs answering. Bank payments still waiting for an answer are
// mentioned too.
export function nightlyPrompt(
  summary: {
    count: number;
    cents: number;
    waiting?: number;
  },
  spendDate = todayInSingapore(),
): string {
  const lines = [
    `Daily spending — ${formatLongDate(spendDate)}`,
    `Already recorded: ${formatCurrency(summary.cents)}`,
    `Payments counted: ${summary.count}`,
  ];
  if (summary.waiting) {
    lines.push(
      `Awaiting your decision: ${summary.waiting} payment${summary.waiting === 1 ? "" : "s"}`,
    );
  }
  lines.push(
    summary.count > 0
      ? "Any other spending? Send the amounts or tap That's all."
      : "Any spending? Send the amounts.",
  );
  return lines.join("\n");
}

export function thatsAllKeyboard(date: string) {
  return {
    inline_keyboard: [
      [{ text: "That's all", callback_data: `exp:done:${date}` }],
    ],
  };
}
