// Block[] ⇄ the gvim markdown dialect (docs/markdown-format.md). parse(serialize(b)) must
// equal b for every Block[] that fromDocs can produce; scripts/e2e.ts checks that against a
// real doc.

import type { Block, Bullet, Inline, Link, NamedStyle, Para } from "./model.ts";
import { normalizeInlines } from "./model.ts";
import {
  BLOCK_CLOSE,
  BLOCK_OPEN,
  blockPlaceholder,
  INLINE_CLOSE,
  INLINE_OPEN,
  inlinePlaceholder,
  placeholderId,
} from "./placeholders.ts";

export const SOFT_BREAK = "\u000b";

const STYLE_PREFIX: Record<NamedStyle, string> = {
  NORMAL_TEXT: "",
  TITLE: "% ",
  SUBTITLE: "%% ",
  HEADING_1: "# ",
  HEADING_2: "## ",
  HEADING_3: "### ",
  HEADING_4: "#### ",
  HEADING_5: "##### ",
  HEADING_6: "###### ",
};
const PREFIX_STYLE: Record<string, NamedStyle> = Object.fromEntries(
  Object.entries(STYLE_PREFIX)
    .filter(([, p]) => p !== "")
    .map(([style, p]) => [p.trimEnd(), style as NamedStyle]),
);

const STYLE_PREFIX_RE = /^(#{1,6}|%{1,2}) /;
const LIST_PREFIX_RE = /^( *)(- \[[ xX]\] |- |\d+\. )/;

// ---------- serialize ----------

// Inside link text every bracket is escaped (the parser stops a link at a nested "[").
// Elsewhere a "[" can only open a link if a "](" follows, so escaping "](" — a "]" whose next
// char is "(" — is enough, and ordinary "[x]" stays readable.
function escapeText(text: string, inLink: boolean, nextChar: string | undefined): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const after = i + 1 < text.length ? text[i + 1] : nextChar;
    if (c === SOFT_BREAK) out += "\\\n";
    else if ("\\*⟦⟧⟪⟫".includes(c)) out += `\\${c}`;
    else if ((c === "[" || c === "]") && inLink) out += `\\${c}`;
    else if (c === "]" && after === "(") out += "\\]";
    else if (c === "[" && text[i - 1] === "^")
      out += "\\["; // not a new footnote (footnotes.ts)
    else out += c;
  }
  return out;
}

function escapeTarget(target: string): string {
  return target.replace(/[\\)]/g, (c) => `\\${c}`);
}

export function linkTarget(link: Link): string {
  if ("url" in link) return link.url;
  if ("heading" in link)
    return `#heading=${link.heading.id}${link.heading.tabId ? `@${link.heading.tabId}` : ""}`;
  if ("bookmark" in link)
    return `#bookmark=${link.bookmark.id}${link.bookmark.tabId ? `@${link.bookmark.tabId}` : ""}`;
  return `#tab=${link.tabId}`;
}

function serializeInlines(inlines: Inline[]): string {
  let out = "";
  let bold = false;
  let italic = false;
  let openLink: Link | null = null;
  const toggleTo = (b: boolean, i: boolean) => {
    if (b !== bold && i !== italic) out += "***";
    else if (b !== bold) out += "**";
    else if (i !== italic) out += "*";
    bold = b;
    italic = i;
  };
  const closeLink = () => {
    if (openLink) out += `](${escapeTarget(linkTarget(openLink))})`;
    openLink = null;
  };
  inlines.forEach((inline, n) => {
    if (inline.kind === "atom") {
      out += inlinePlaceholder(inline.label, inline.id);
      return;
    }
    if (JSON.stringify(inline.link) !== JSON.stringify(openLink)) {
      // Close styling inside the link before closing it, so `**[a](u)**` reads naturally.
      if (openLink) toggleTo(false, false);
      closeLink();
      if (inline.link) {
        toggleTo(false, false);
        out += "[";
        openLink = inline.link;
      }
    }
    toggleTo(inline.bold, inline.italic);
    const next = inlines[n + 1];
    out += escapeText(
      inline.text,
      inline.link !== null,
      next?.kind === "text" ? next.text[0] : undefined,
    );
  });
  toggleTo(false, false);
  closeLink();
  return out;
}

export function serialize(blocks: Block[]): string {
  return serializeBlocks(blocks).join("\n");
}

// One string per block (a block with soft breaks spans several buffer lines).
export function serializeBlocks(blocks: Block[]): string[] {
  const lines: string[] = [];
  // Cosmetic numbering: per nesting level, restarting when the kind at that level changes.
  const counters: { kind: string; n: number }[] = [];
  for (const block of blocks) {
    if (block.kind === "blockAtom") {
      lines.push(blockPlaceholder(block.label, block.id));
      counters.length = 0;
      continue;
    }
    let prefix = "";
    if (block.bullet) {
      const { kind, level } = block.bullet;
      counters.length = level + 1;
      const prev = counters[level];
      const n = prev && prev.kind === kind ? prev.n + 1 : 1;
      counters[level] = { kind, n };
      const marker = kind === "number" ? `${n}. ` : kind === "check" ? "- [ ] " : "- ";
      prefix = "  ".repeat(level) + marker;
    } else {
      counters.length = 0;
    }
    const stylePrefix = STYLE_PREFIX[block.style];
    let body = serializeInlines(block.inlines);
    // Escape a leading sequence the parser would otherwise read as a prefix.
    // A bullet item whose text starts with "[ ] " would read back as a checklist item.
    if (block.bullet && stylePrefix === "" && /^\[[ xX]\] /.test(body)) body = `\\${body}`;
    // A plain paragraph starting with "// " would read back as a local note (notes.ts).
    if (prefix === "" && stylePrefix === "" && /^\/\/( |$)/.test(body)) body = `\\${body}`;
    if (stylePrefix === "") {
      if (STYLE_PREFIX_RE.test(body)) body = `\\${body}`;
      else if (!block.bullet && LIST_PREFIX_RE.test(body)) body = escapeListPrefix(body);
    }
    lines.push(prefix + stylePrefix + body);
  }
  return lines;
}

function escapeListPrefix(body: string): string {
  const m = LIST_PREFIX_RE.exec(body);
  if (!m) return body;
  const spaces = m[1] ?? "";
  const marker = m[2] ?? "";
  // "- x" → "\- x"; "12. x" → "12\. x"
  const escaped = marker.startsWith("-") ? `\\${marker}` : marker.replace(".", "\\.");
  return spaces + escaped + body.slice(spaces.length + marker.length);
}

// ---------- parse ----------

function isEscapable(c: string): boolean {
  return /[!-/:-@[-`{-~]/.test(c) || "⟦⟧⟪⟫".includes(c);
}

// Physical lines → logical paragraphs (a line ending in an odd number of "\" continues).
function logicalLines(markdown: string): string[] {
  const out: string[] = [];
  let pending: string | null = null;
  for (const line of markdown.split("\n")) {
    const joined: string = pending === null ? line : pending + SOFT_BREAK + line;
    const trailing = /\\*$/.exec(joined)?.[0].length ?? 0;
    if (trailing % 2 === 1) {
      pending = joined.slice(0, -1);
      continue;
    }
    pending = null;
    out.push(joined);
  }
  if (pending !== null) out.push(pending);
  return out;
}

export function parseTarget(target: string): Link {
  const m = /^#(heading|bookmark|tab)=([^@]*)(?:@(.*))?$/.exec(target);
  if (!m) return { url: target };
  const [, kind, id = "", tabId] = m;
  if (kind === "tab") return { tabId: id };
  const ref = tabId ? { id, tabId } : { id };
  return kind === "heading" ? { heading: ref } : { bookmark: ref };
}

// Find "](target)" closing a link opened at `open`. Returns [closeBracket, end, target].
function findLinkClose(s: string, open: number): [number, number, string] | null {
  for (let i = open + 1; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "[") return null;
    if (c !== "]") continue;
    if (s[i + 1] !== "(") return null;
    let target = "";
    for (let j = i + 2; j < s.length; j++) {
      const d = s[j];
      if (d === "\\" && j + 1 < s.length) {
        target += s[j + 1];
        j++;
        continue;
      }
      if (d === ")") return [i, j + 1, target];
      target += d;
    }
    return null;
  }
  return null;
}

function parseInlines(s: string): Inline[] {
  const inlines: Inline[] = [];
  let bold = false;
  let italic = false;
  let link: Link | null = null;
  let linkClose = -1; // index of "]" ending the current link
  let linkEnd = -1; // index after ")"
  let text = "";
  const flush = () => {
    if (text) inlines.push({ kind: "text", text, bold, italic, link });
    text = "";
  };
  let i = 0;
  while (i < s.length) {
    if (i === linkClose) {
      flush();
      link = null;
      i = linkEnd;
      linkClose = -1;
      continue;
    }
    const c = s[i] as string;
    if (c === "\\" && i + 1 < s.length && isEscapable(s[i + 1] as string)) {
      text += s[i + 1];
      i += 2;
      continue;
    }
    if (c === "*") {
      let n = 0;
      while (s[i + n] === "*") n++;
      if (n <= 3) {
        flush();
        if (n !== 1) bold = !bold;
        if (n !== 2) italic = !italic;
      } else {
        text += "*".repeat(n);
      }
      i += n;
      continue;
    }
    if (c === "[" && link === null) {
      const close = findLinkClose(s, i);
      if (close) {
        flush();
        [linkClose, linkEnd] = close;
        link = parseTarget(close[2]);
        i++;
        continue;
      }
    }
    if (c === INLINE_OPEN) {
      const end = s.indexOf(INLINE_CLOSE, i);
      if (end !== -1) {
        flush();
        const body = s.slice(i + 1, end);
        const id = placeholderId(body);
        const label = body.slice(0, Math.max(0, body.length - id.length - 3));
        inlines.push({ kind: "atom", id, label, docLen: -1 });
        i = end + 1;
        continue;
      }
    }
    text += c;
    i++;
  }
  flush();
  return normalizeInlines(inlines);
}

function parseLine(line: string): Block {
  if (line.startsWith(BLOCK_OPEN) && line.endsWith(BLOCK_CLOSE)) {
    const body = line.slice(1, -1);
    const id = placeholderId(body);
    return {
      kind: "blockAtom",
      id,
      label: body.slice(0, Math.max(0, body.length - id.length - 3)),
      docLen: -1,
    };
  }
  let rest = line;
  let bullet: Bullet | null = null;
  const list = LIST_PREFIX_RE.exec(rest);
  if (list) {
    const spaces = list[1] ?? "";
    const marker = list[2] ?? "";
    const kind = marker.startsWith("- [") ? "check" : marker.startsWith("-") ? "bullet" : "number";
    bullet = { kind, level: Math.floor(spaces.length / 2) };
    rest = rest.slice(list[0].length);
  }
  let style: NamedStyle = "NORMAL_TEXT";
  const st = STYLE_PREFIX_RE.exec(rest);
  if (st) {
    style = PREFIX_STYLE[st[1] ?? ""] ?? "NORMAL_TEXT";
    rest = rest.slice(st[0].length);
  }
  const para: Para = { kind: "para", style, bullet, inlines: parseInlines(rest) };
  return para;
}

export function parse(markdown: string): Block[] {
  return logicalLines(markdown).map(parseLine);
}
