import { todayInSingapore } from "../dates.js";
import { formatCurrency, formatLongDate } from "../expenditure.js";
import {
  expenditureStore,
  SpendingInputError,
  type DatedSpendingInput,
  type DatedSpendingResult,
  type ExpenditureStore,
} from "../expenditure-store.js";

export function spendingActions(
  source: { ownerId: string; chatId: string; messageId: number },
  options: {
    store?: Pick<ExpenditureStore, "applyDatedInputs">;
    now?: () => Date;
    onApplied?: (results: DatedSpendingResult[], now: Date) => Promise<void>;
  } = {},
) {
  const store = options.store ?? expenditureStore;
  const logExpenditureBatch = async (
    inputs: DatedSpendingInput[],
  ): Promise<string> => {
    const now = options.now?.() ?? new Date();
    let results: DatedSpendingResult[];
    try {
      results = await store.applyDatedInputs(
        source.ownerId,
        source.chatId,
        source.messageId,
        inputs,
        now,
      );
    } catch (error) {
      if (error instanceof SpendingInputError)
        return `Error: ${error.message} No entries in this batch were saved.`;
      throw error;
    }
    const applied = results.filter((r) => r.kind === "applied");
    if (applied.length && options.onApplied) {
      try {
        await options.onApplied(applied, now);
      } catch (error) {
        console.error(
          `Spending saved, but notification failed (${error instanceof Error ? error.name : typeof error})`,
        );
      }
    }
    return results
      .map((r) =>
        r.kind === "duplicate"
          ? `Already recorded for ${formatLongDate(r.date)}; not applied again. Day total: ${formatCurrency(r.totalCents)}.`
          : `${r.mode === "add" ? "Added" : "Removed"} ${formatCurrency(r.amountCents)} ${r.mode === "add" ? "to" : "from"} ${formatLongDate(r.date)}. Day total: ${formatCurrency(r.totalCents)}.`,
      )
      .join("\n");
  };
  return {
    logExpenditureBatch,
    logExpenditure: (
      amountCents: number,
      date: string | undefined,
      mode: "add" | "remove",
    ) =>
      logExpenditureBatch([
        { date: date ?? todayInSingapore(options.now?.()), amountCents, mode },
      ]),
  };
}
