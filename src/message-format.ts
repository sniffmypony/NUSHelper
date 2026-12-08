import type { Context, MiddlewareFn } from "telegraf";

// Telegram offsets count UTF-16 code units, just like JS string indices.
// Entities leave names, punctuation and user-supplied text untouched.
export function messageEmphasis(text: string) {
  const pattern =
    /(?:(?:\b[A-Z]{3}|\bRM|\bRp)\s*|(?:US|S|A|HK|NT|NZ|C)?[$＄]|\p{Sc})\s*\d+(?:[,.]\d+)*|\b\d+(?:[,.]\d+)*\s*[A-Z]{3}\b|\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{4}\b/gu;
  return [...text.matchAll(pattern)].map((match) => ({
    type: "bold" as const,
    offset: match.index!,
    length: match[0].length,
  }));
}

export function formattedMessage(text: string) {
  const entities = messageEmphasis(text);
  return entities.length ? { text, entities } : { text };
}

// Decimal money followed by another dollar amount is not a LaTeX span.
// Numeric formulas such as $2.00$ and $2.00 + 1$ are still protected.
function mapMarkdownProse(
  text: string,
  transform: (part: string) => string,
  insideBold = false,
): string {
  return text
    .split(
      /(```[\s\S]*?```|`[^`\n]*`|\*\*[\s\S]*?\*\*|\$\$[\s\S]*?\$\$|(?<![\w\\])\$(?!\d[\d,]*\.\d{2}\b(?!\$|\s*[+\-*/=^_\\]))[^$\n]+\$(?!\d))/g,
    )
    .map((part, index) => {
      if (index % 2)
        return insideBold && part.startsWith("**")
          ? `**${mapMarkdownProse(part.slice(2, -2), transform)}**`
          : part;
      return transform(part);
    })
    .join("");
}

export function protectMarkdownCurrency(text: string): string {
  return mapMarkdownProse(
    text,
    (part) =>
      part
        .replace(/\bS\$(?=\d)/g, "S＄")
        .replace(/(?<![\w\\])\$(?=\d[\d,]*\.\d{2}\b)/g, "＄"),
    true,
  );
}

// Only touch prose, never code, LaTeX or already-bold spans. Amounts in
// Markdown use a fullwidth dollar sign so they cannot start a formula.
export function emphasizeMarkdown(text: string): string {
  return mapMarkdownProse(text, (part) => {
    for (const entity of messageEmphasis(part).reverse()) {
      const start = entity.offset;
      const end = start + entity.length;
      part = `${part.slice(0, start)}**${part.slice(start, end).replace(/\$/g, "＄")}**${part.slice(end)}`;
    }
    return part;
  });
}

export const emphasizeReplies: MiddlewareFn<Context> = async (ctx, next) => {
  const reply = ctx.reply.bind(ctx);
  ctx.reply = (text, extra) => {
    if (typeof text !== "string" || extra?.parse_mode || extra?.entities) {
      return reply(text, extra);
    }
    const { text: body, ...format } = formattedMessage(text);
    return reply(body, { ...extra, ...format });
  };
  return next();
};
