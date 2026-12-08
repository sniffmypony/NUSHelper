import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("../src/db/client.js", () => ({ db: {} }));
vi.mock("../src/expenditure-store.js", () => ({
  expenditureStore: { entriesForDate: vi.fn(), daysInRange: vi.fn() },
}));
import { expenditureStore } from "../src/expenditure-store.js";
import { expenditureEntries } from "../src/bot-actions.js";

beforeEach(() => vi.resetAllMocks());
describe("saved spending details", () => {
  it("shows actual saved amounts and merchants, without claiming to recover the original split", async () => {
    vi.mocked(expenditureStore.entriesForDate).mockResolvedValue([
      {
        kind: "initial",
        amountCents: 11915,
        createdAt: new Date("2026-12-03T12:00:00Z"),
        merchant: null,
        source: null,
      },
      {
        kind: "add",
        amountCents: 5860,
        createdAt: new Date("2026-12-08T12:00:00Z"),
        merchant: null,
        source: null,
      },
      {
        kind: "applepay",
        amountCents: 1000,
        createdAt: new Date("2026-12-03T13:00:00Z"),
        merchant: "NOM NOM Family",
        source: "email",
      },
      {
        kind: "remove",
        amountCents: 1000,
        createdAt: new Date("2026-12-03T14:00:00Z"),
        merchant: null,
        source: null,
      },
    ]);
    vi.mocked(expenditureStore.daysInRange).mockResolvedValue([
      { spendDate: "2026-12-03", totalCents: 17775, status: "logged" },
    ]);
    const result = await expenditureEntries("2026-12-03", "123");
    expect(expenditureStore.entriesForDate).toHaveBeenCalledWith(
      "123",
      "2026-12-03",
    );
    expect(result).toContain("Day total: $177.75");
    expect(result).toContain("Manual adjustment: +$119.15");
    expect(result).toContain("Bank payment to NOM NOM Family: +$10.00");
    expect(result).toContain("Manual adjustment: −$10.00");
    expect(result).toContain("not the original individual numbers");
    expect(result).not.toContain("do not fully explain");
  });
  it("acknowledges missing detail rather than inventing purchases", async () => {
    vi.mocked(expenditureStore.entriesForDate).mockResolvedValue([]);
    vi.mocked(expenditureStore.daysInRange).mockResolvedValue([
      { spendDate: "2026-12-03", totalCents: 11915, status: "logged" },
    ]);
    const result = await expenditureEntries("2026-12-03", "123");
    expect(result).toContain("No saved adjustment details");
    expect(result).toContain("do not fully explain");
  });
});
