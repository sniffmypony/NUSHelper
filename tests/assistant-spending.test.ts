import { describe, it, expect, vi } from "vitest";
vi.mock("../src/db/client.js", () => ({ db: {} }));
import { spendingActions } from "../src/assistant/spending.js";
import {
  SpendingInputError,
  type DatedSpendingInput,
  type DatedSpendingResult,
} from "../src/expenditure-store.js";

const now = new Date("2026-12-08T12:00:00Z");
const source = { ownerId: "123", chatId: "123", messageId: 40 };

describe("assistant spending writes", () => {
  it("allows multiple dates from one Telegram or web message", async () => {
    const store = {
      applyDatedInputs: vi.fn(
        async (
          _owner: string,
          _chat: string,
          _message: number,
          entries: DatedSpendingInput[],
        ) =>
          entries.map((e) => ({
            ...e,
            kind: "applied" as const,
            totalCents: e.amountCents,
          })),
      ),
    };
    const onApplied = vi.fn(async () => {});
    const actions = spendingActions(source, {
      store,
      now: () => now,
      onApplied,
    });
    for (const day of [3, 4, 5, 6, 7])
      expect(
        await actions.logExpenditure(5860, `2026-12-0${day}`, "add"),
      ).toContain("Added $58.60");
    expect(store.applyDatedInputs).toHaveBeenCalledTimes(5);
    expect(onApplied).toHaveBeenCalledTimes(5);
  });

  it("reports duplicates honestly without sending another confirmation", async () => {
    const store = {
      applyDatedInputs: vi.fn(
        async () =>
          [
            {
              date: "2026-12-03",
              amountCents: 5860,
              mode: "add",
              kind: "duplicate",
              totalCents: 17775,
            },
          ] as DatedSpendingResult[],
      ),
    };
    const onApplied = vi.fn(async () => {});
    const actions = spendingActions(source, {
      store,
      now: () => now,
      onApplied,
    });
    expect(await actions.logExpenditure(5860, "2026-12-03", "add")).toContain(
      "not applied again",
    );
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("does not consume a successful write allowance when validation fails", async () => {
    const store = {
      applyDatedInputs: vi
        .fn()
        .mockRejectedValueOnce(new SpendingInputError("Invalid date"))
        .mockResolvedValueOnce([
          {
            date: "2026-12-03",
            amountCents: 5860,
            mode: "add",
            kind: "applied",
            totalCents: 5860,
          },
        ]),
    };
    const actions = spendingActions(source, { store, now: () => now });
    expect(await actions.logExpenditure(5860, "2026-12-09", "add")).toContain(
      "No entries in this batch",
    );
    expect(await actions.logExpenditure(5860, "2026-12-03", "add")).toContain(
      "Added",
    );
  });

  it("still reports a saved write if notification delivery fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const store = {
        applyDatedInputs: vi.fn(
          async () =>
            [
              {
                date: "2026-12-03",
                amountCents: 5860,
                mode: "add",
                kind: "applied",
                totalCents: 5860,
              },
            ] as DatedSpendingResult[],
        ),
      };
      const actions = spendingActions(source, {
        store,
        now: () => now,
        onApplied: async () => {
          throw new Error("Telegram unavailable");
        },
      });
      expect(await actions.logExpenditure(5860, "2026-12-03", "add")).toContain(
        "Added $58.60",
      );
      expect(store.applyDatedInputs).toHaveBeenCalledOnce();
    } finally {
      error.mockRestore();
    }
  });
});
