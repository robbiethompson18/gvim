// Docs' own autocorrect turns straight quotes curly and `--` into an em dash as you type. gvim
// does the same, so text typed here doesn't stand out next to text collaborators typed in Docs.
// Never inside things that must stay literal: escapes, placeholders, link targets, URLs.

// A quote right after one of these (or at the start of a line) opens; anywhere else it closes.
const OPENS_AFTER = /[\s([{“‘—–\-/]/;

export function smartQuote(prev: string | undefined, quote: "'" | '"'): string {
  const opening = prev === undefined || OPENS_AFTER.test(prev);
  if (quote === "'") return opening ? "‘" : "’";
  return opening ? "“" : "”";
}

// Is the end of `before` (the line up to the cursor) somewhere typography must not touch?
export function literalContext(before: string): boolean {
  let slashes = 0;
  for (let i = before.length - 1; i >= 0 && before[i] === "\\"; i--) slashes++;
  if (slashes % 2 === 1) return true; // escaped: the user wants the literal character
  if (before.lastIndexOf("⟦") > before.lastIndexOf("⟧")) return true;
  const target = before.lastIndexOf("](");
  if (target !== -1 && !before.slice(target + 2).includes(")")) return true;
  const token = /\S*$/.exec(before)?.[0] ?? "";
  return token.includes("://") || token.startsWith("www.");
}

// `:Fix` — the same conversions over existing text. Returns the text unchanged where nothing
// applies, so callers can diff it.
export function smartenText(text: string): string {
  let out = "";
  let lineStart = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "\n") lineStart = out.length + 1;
    const isQuote = c === "'" || c === '"';
    const isDash = c === "-" && text[i + 1] === "-" && text[i + 2] !== "-" && text[i - 1] !== "-";
    if ((isQuote || isDash) && !literalContext(out.slice(lineStart))) {
      if (isQuote) out += smartQuote(i === 0 ? undefined : out[out.length - 1], c);
      else {
        out += "—";
        i++;
      }
      continue;
    }
    out += c;
  }
  return out;
}
