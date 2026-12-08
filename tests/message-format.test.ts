import { describe, expect, it, vi } from "vitest";
import type { Context } from "telegraf";
import {
  emphasizeMarkdown,
  emphasizeReplies,
  formattedMessage,
  messageEmphasis,
  protectMarkdownCurrency,
} from "../src/message-format.js";

describe("message emphasis", () => {
  it("covers foreign currencies and fullwidth dollars in fallback messages", () => {
    const text =
      "A$12.00, HK$50, ₩1000, ฿20, Rp 10000, CHF 5.00, 12.00 USD, ＄9.80";
    expect(
      messageEmphasis(text).map(({ offset, length }) =>
        text.slice(offset, offset + length),
      ),
    ).toEqual([
      "A$12.00",
      "HK$50",
      "₩1000",
      "฿20",
      "Rp 10000",
      "CHF 5.00",
      "12.00 USD",
      "＄9.80",
    ]);
  });
  it("distinguishes decimal formulas from prices, including already-bold prices", () => {
    const formulas = "Compute $2.00$ and $2.00 + 1$ and $2.00+1$.";
    expect(protectMarkdownCurrency(emphasizeMarkdown(formulas))).toBe(formulas);
    expect(
      protectMarkdownCurrency(
        emphasizeMarkdown("Paid $2.00 and $3.00, plus **$12.00**."),
      ),
    ).toBe("Paid **＄2.00** and **＄3.00**, plus **＄12.00**.");
  });
  it("bolds dates and all monetary amounts, with correct offsets after emoji", () => {
    const text =
      "🧾 Paid $34.60 on 7 Dec 2026. Total: $1,234.50; original: US$12.00.";
    expect(
      messageEmphasis(text).map(({ offset, length }) =>
        text.slice(offset, offset + length),
      ),
    ).toEqual(["$34.60", "7 Dec 2026", "$1,234.50", "US$12.00"]);
    expect(formattedMessage("NOM <NOM> & Family")).toEqual({
      text: "NOM <NOM> & Family",
    });
  });

  it("adds formatting to command and payment replies without parsing names as markup", async () => {
    const reply = vi.fn(async () => ({}));
    const ctx = { reply } as unknown as Context;
    await emphasizeReplies(ctx, async () => {});
    await ctx.reply("Paid $4.00 to <A&B>");
    expect(reply).toHaveBeenCalledWith("Paid $4.00 to <A&B>", {
      entities: [{ type: "bold", offset: 5, length: 5 }],
    });
  });

  it("preserves explicit formatting and LaTeX while emphasizing prose", () => {
    expect(
      emphasizeMarkdown(
        "Paid $9.80 on 8 Dec 2026; $x = 1$ and $2^n$. `cost $4.00` **$5.00**",
      ),
    ).toBe(
      "Paid **＄9.80** on **8 Dec 2026**; $x = 1$ and $2^n$. `cost $4.00` **$5.00**",
    );
  });
});
