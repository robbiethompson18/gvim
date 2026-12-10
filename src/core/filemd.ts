// The file dialect: a Docs tab as ordinary blog-style markdown (docs/file-mirror.md), so it can be
// edited in VS Code and formatted by Prettier. Paragraphs are separated by blank lines and may be
// hard-wrapped, italics may be `_x_`, footnotes are `[^1]` with a definition below, and a local
// note is an HTML comment in its own paragraph.
//
// Unlike the line dialect (markdown.ts) this one is lossy: Prettier collapses blank lines and
// double spaces, CommonMark can't say "nested bullet with no parent", and so on. So an edited
// file is never converted back wholesale. buildLens records how the base revision looks through
// the dialect, applyFile diffs an edited file against that, and only the paragraphs that differ
// are taken from the file. Everything else keeps its exact line-dialect source, including the
// blank paragraphs the file doesn't show.

import type { Heading, List, Nodes, Paragraph, PhrasingContent, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { diffComm, diffIndices } from "node-diff3";
import { linkTarget, parse, parseTarget, SOFT_BREAK, serializeBlocks } from "./markdown.ts";
import { MARKER_BASE, MARKER_MINE, MARKER_SPLIT, MARKER_THEIRS } from "./merge.ts";
import {
  type AtomInline,
  type Block,
  type Bullet,
  type Inline,
  type Link,
  type ListKind,
  type NamedStyle,
  normalizeInlines,
  type Para,
  sameLink,
  type TextInline,
} from "./model.ts";
import { continues, isNoteLine } from "./notes.ts";
import { blockPlaceholder, inlinePlaceholder, placeholderId } from "./placeholders.ts";

// A local note: one HTML comment in the file, one or more "// " lines in the line dialect.
export type NoteItem = { kind: "note"; lines: string[] };
export type Item = Block | NoteItem;

// In the line dialect a note is one line, so a multi-line comment is several note lines, the
// later ones marked "// ┆ ...".
const NOTE_CONTINUATION = "┆";
// Brackets a new footnote's text inside a paragraph's text until itemsToLine writes it as ^[...].
const NEW_FOOTNOTE_OPEN = "";
const NEW_FOOTNOTE_CLOSE = "";

const EMPTY_FOOTNOTE = "(empty footnote)";
const FOOTNOTE_LABEL_RE = /^footnote (\d+): ?([\s\S]*)$/;

// ---------- line dialect ⇄ items ----------

export function lineItems(lineMarkdown: string): Item[] {
  const items: Item[] = [];
  let pending: string[] = [];
  for (const line of lineMarkdown.split("\n")) {
    if (pending.length === 0 && isNoteLine(line)) {
      const text = line.slice(3);
      const prev = items[items.length - 1];
      const continuation = text === NOTE_CONTINUATION || text.startsWith(`${NOTE_CONTINUATION} `);
      if (prev?.kind === "note" && continuation) prev.lines.push(text.slice(2));
      else items.push({ kind: "note", lines: [text] });
      continue;
    }
    pending.push(line);
    if (continues(line)) continue;
    items.push(...parse(pending.join("\n")));
    pending = [];
  }
  if (pending.length > 0) items.push(...parse(pending.join("\n")));
  return items;
}

function noteToLines(note: NoteItem): string[] {
  return note.lines.map((line, i) => {
    const text = i === 0 ? line : line ? `${NOTE_CONTINUATION} ${line}` : NOTE_CONTINUATION;
    return text ? `// ${text}` : "//";
  });
}

// "^[...]" ends at the first bare "]" and allows one level of nesting; escape every bracket.
function escapeBrackets(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "\\" && i + 1 < text.length) {
      out += c + text[i + 1];
      i++;
    } else out += c === "[" || c === "]" ? `\\${c}` : c;
  }
  return out;
}

export function itemsToLine(items: Item[]): string {
  const blocks = items.filter((item): item is Block => item.kind !== "note");
  const serialized = serializeBlocks(blocks);
  const newFootnote = new RegExp(
    `${NEW_FOOTNOTE_OPEN}([^${NEW_FOOTNOTE_CLOSE}]*)${NEW_FOOTNOTE_CLOSE}`,
    "g",
  );
  let next = 0;
  return items
    .flatMap((item) =>
      item.kind === "note"
        ? noteToLines(item)
        : [
            (serialized[next++] ?? "").replace(
              newFootnote,
              (_m, body: string) => `^[${escapeBrackets(body)}]`,
            ),
          ],
    )
    .join("\n");
}

// A paragraph the file doesn't show: empty or whitespace, and not a list item.
function isBlank(item: Item): boolean {
  return (
    item.kind === "para" &&
    item.bullet === null &&
    item.inlines.every((inline) => inline.kind === "text" && inline.text.trim() === "")
  );
}

const BLANK: Para = { kind: "para", style: "NORMAL_TEXT", bullet: null, inlines: [] };

function keyOf(item: Item): string {
  return item.kind === "note" ? `//${item.lines.join("\n")}` : (serializeBlocks([item])[0] ?? "");
}

// The base revision's placeholders, so a "⟦... · id⟧" or "[^3]" in the file resolves to the same
// atom. Anything that names an id the base doesn't have is ordinary text.
export type Atoms = {
  inline: Map<string, AtomInline>;
  block: Map<string, string>; // id → label
  footnotes: Map<string, AtomInline>; // footnote number → atom
};

function collectAtoms(items: Item[]): Atoms {
  const atoms: Atoms = { inline: new Map(), block: new Map(), footnotes: new Map() };
  for (const item of items) {
    if (item.kind === "blockAtom") atoms.block.set(item.id, item.label);
    if (item.kind !== "para") continue;
    for (const inline of item.inlines) {
      if (inline.kind !== "atom") continue;
      atoms.inline.set(inline.id, inline);
      const number = FOOTNOTE_LABEL_RE.exec(inline.label)?.[1];
      if (inline.id.startsWith("fn:") && number) atoms.footnotes.set(number, inline);
    }
  }
  return atoms;
}

// ---------- render: items → file markdown (before Prettier) ----------

export type FrontMatter = { gdoc: string; title: string };

function isWordChar(c: string | undefined): boolean {
  return c !== undefined && /[\p{L}\p{N}]/u.test(c);
}

// Escape text so CommonMark reads it back literally. `before`/`after` are the neighbouring
// characters, for the rules that depend on them.
function escapePlain(
  text: string,
  inLink: boolean,
  before: string | undefined,
  after: string | undefined,
): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const prev = i > 0 ? text[i - 1] : before;
    const next = i + 1 < text.length ? text[i + 1] : after;
    if (c === SOFT_BREAK) out += SOFT_BREAK;
    else if (c === "\n") out += " ";
    else if (c === "\\" || c === "*" || c === "`") out += `\\${c}`;
    // snake_case needs no escape: an underscore between word characters can't open emphasis.
    else if (c === "_") out += isWordChar(prev) && isWordChar(next) ? "_" : "\\_";
    else if (c === "[") out += inLink || next === "^" ? "\\[" : "[";
    // "](" is a link, "][" a reference link, "]:" a link definition.
    else if (c === "]") out += inLink || (next && "([:".includes(next)) ? "\\]" : "]";
    else if (c === "<") out += next && /[A-Za-z/!?]/.test(next) ? "\\<" : "<";
    else if (c === "!") out += next === "[" ? "\\!" : "!";
    else if (c === "&") out += /^&#?[A-Za-z0-9]{1,32};/.test(text.slice(i)) ? "\\&" : "&";
    else out += c;
  }
  return out;
}

// A backtick run, text, and the same run again: an inline code span, which CommonMark reads
// without escapes. Docs has no code style, so the backticks are part of the text.
const NOT_BACKTICK = `[^${SOFT_BREAK}\`]`;
const CODE_SPAN_RE = new RegExp(
  `(?<!\`)(\`+)(?!\`)(${NOT_BACKTICK}|${NOT_BACKTICK}[^${SOFT_BREAK}]*?${NOT_BACKTICK})\\1(?!\`)`,
  "g",
);

function escapeText(
  text: string,
  inLink: boolean,
  before: string | undefined,
  after: string | undefined,
): string {
  let out = "";
  let at = 0;
  for (const m of text.matchAll(CODE_SPAN_RE)) {
    out += escapePlain(text.slice(at, m.index), inLink, at === 0 ? before : "`", "`");
    out += m[0];
    at = m.index + m[0].length;
  }
  return out + escapePlain(text.slice(at), inLink, at === 0 ? before : "`", after);
}

function fileLinkTarget(link: Link): string {
  const target = linkTarget(link);
  if (/^[^\s()<>\\]+$/.test(target)) return target;
  return `<${target.replace(/[\\<>]/g, (c) => `\\${c}`)}>`;
}

// Escape whatever would make a line start a different block, and keep leading whitespace
// (markdown drops it, or reads four spaces as code).
function guardLineStart(line: string, inPlainBullet: boolean): string {
  let rest = line;
  let lead = "";
  while (rest[0] === " " || rest[0] === "\t") {
    lead += rest[0] === " " ? "&#32;" : "&#9;";
    rest = rest.slice(1);
  }
  if (/^(#{1,6}([ \t]|$)|>|[-+]([ \t]|$)|--|~~~|%{1,2} )/.test(rest)) rest = `\\${rest}`;
  else if (/^\d{1,9}[.)]([ \t]|$)/.test(rest)) rest = rest.replace(/[.)]/, (c) => `\\${c}`);
  else if (inPlainBullet && /^\[[ xX]\] /.test(rest)) rest = `\\${rest}`;
  return lead + rest;
}

type Styled = { text: string; bold: boolean; italic: boolean; link: Link | null };

// CommonMark won't open emphasis before a space or close it after one, so the whitespace at the
// edges of a styled run goes outside the markers.
function hoistWhitespace(inlines: Inline[]): (Styled | AtomInline)[] {
  const out: (Styled | AtomInline)[] = [];
  const push = (run: Styled) => {
    const prev = out[out.length - 1];
    if (run.text === "") return;
    if (
      prev &&
      !("kind" in prev) &&
      prev.bold === run.bold &&
      prev.italic === run.italic &&
      sameLink(prev.link, run.link)
    )
      prev.text += run.text;
    else out.push(run);
  };
  for (const inline of inlines) {
    if (inline.kind === "atom") {
      out.push(inline);
      continue;
    }
    const { text, bold, italic, link } = inline;
    if (!bold && !italic) {
      push({ text, bold, italic, link });
      continue;
    }
    const core = text.trim();
    const start = text.indexOf(core);
    const plain = { bold: false, italic: false, link };
    push({ ...plain, text: core === "" ? text : text.slice(0, start) });
    push({ text: core, bold, italic, link });
    push({ ...plain, text: core === "" ? "" : text.slice(start + core.length) });
  }
  return out;
}

type RenderContext = {
  heading: boolean; // one line only: a soft break becomes a space
  indent: number; // columns a continuation line is indented by (inside a list item)
  footnotes: Map<string, string>; // number → text of the footnotes this chunk references
};

function renderInlines(inlines: Inline[], ctx: RenderContext): string {
  const runs = hoistWhitespace(inlines);
  let out = "";
  const open: ("bold" | "italic")[] = [];
  let openLink: Link | null = null;
  const marker = (style: "bold" | "italic") => (style === "bold" ? "**" : "*");
  // Close styles until only wanted ones are open (a wanted one above an unwanted one closes too,
  // and reopens below), then open the rest.
  const setStyles = (bold: boolean, italic: boolean) => {
    const wanted = (style: "bold" | "italic") => (style === "bold" ? bold : italic);
    while (open.some((style) => !wanted(style))) out += marker(open.pop() as "bold" | "italic");
    for (const style of ["bold", "italic"] as const) {
      if (wanted(style) && !open.includes(style)) {
        open.push(style);
        out += marker(style);
      }
    }
  };
  const closeLink = () => {
    setStyles(false, false);
    if (openLink) out += `](${fileLinkTarget(openLink)})`;
    openLink = null;
  };
  const edgeChar = (run: Styled | AtomInline | undefined, end: "first" | "last") =>
    run && !("kind" in run) ? run.text.at(end === "first" ? 0 : -1) : undefined;

  runs.forEach((run, n) => {
    if ("kind" in run) {
      closeLink();
      const footnote = run.id.startsWith("fn:") ? FOOTNOTE_LABEL_RE.exec(run.label) : null;
      if (footnote) {
        const [, number = "", text = ""] = footnote;
        ctx.footnotes.set(number, text);
        out += `[^${number}]`;
      } else out += inlinePlaceholder(escapePlain(run.label, false, " ", " "), run.id);
      return;
    }
    if (!sameLink(run.link, openLink)) {
      closeLink();
      if (run.link) {
        out += "[";
        openLink = run.link;
      }
    }
    setStyles(run.bold, run.italic);
    out += escapeText(
      run.text,
      run.link !== null,
      edgeChar(runs[n - 1], "last"),
      edgeChar(runs[n + 1], "first"),
    );
  });
  closeLink();

  // A soft break at either end of a paragraph has no markdown form.
  const body = out.replace(new RegExp(`^${SOFT_BREAK}+|${SOFT_BREAK}+$`, "g"), "");
  if (ctx.heading) return body.replaceAll(SOFT_BREAK, " ");
  return body.replaceAll(SOFT_BREAK, `\\\n${" ".repeat(ctx.indent)}`);
}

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

function renderPara(para: Para, ctx: Omit<RenderContext, "heading">): string {
  const prefix = STYLE_PREFIX[para.style];
  const body = renderInlines(para.inlines, { ...ctx, heading: para.style.startsWith("HEADING") });
  if (prefix !== "") return (prefix + body).trimEnd();
  const pad = " ".repeat(ctx.indent);
  const plainBullet = para.bullet !== null && para.bullet.kind !== "check";
  return body
    .split("\n")
    .map((line, i) => {
      const guarded = guardLineStart(i === 0 ? line : line.slice(pad.length), plainBullet);
      return i === 0 ? guarded : pad + guarded;
    })
    .join("\n")
    .trimEnd();
}

function renderComment(note: NoteItem, indent: number): string {
  const pad = " ".repeat(indent);
  const last = note.lines.length - 1;
  return note.lines
    .map((line, i) => {
      let text = i === 0 ? (line ? `<!-- ${line}` : "<!--") : line;
      if (i === last) text = text ? `${text} -->` : "-->";
      return text ? pad + text : "";
    })
    .join("\n");
}

type ListFrame = { level: number; kind: ListKind; n: number; indent: number };

// The body of the file: one chunk per paragraph, list or placeholder, a blank line between.
export function renderBody(items: Item[]): string {
  const chunks: string[] = [];
  let list: { lines: string[]; stack: ListFrame[] } | null = null;
  const footnotes = new Map<string, string>();
  const endChunk = () => {
    if (list) chunks.push(list.lines.join("\n"));
    list = null;
    for (const [number, text] of footnotes) {
      const body = guardLineStart(
        escapePlain(text.replace(/\s+/g, " ").trim(), false, " ", " "),
        false,
      );
      chunks.push(`[^${number}]: ${body || EMPTY_FOOTNOTE}`);
    }
    footnotes.clear();
  };
  for (const item of items) {
    if (isBlank(item)) continue;
    if (item.kind === "note") {
      const frame = list?.stack[list.stack.length - 1];
      if (list && frame) list.lines.push(renderComment(item, frame.indent));
      else chunks.push(renderComment(item, 0));
      continue;
    }
    if (item.kind === "blockAtom") {
      endChunk();
      chunks.push(blockPlaceholder(escapePlain(item.label, false, " ", " "), item.id));
      continue;
    }
    if (!item.bullet) {
      endChunk();
      chunks.push(renderPara(item, { indent: 0, footnotes }));
      endChunk();
      continue;
    }
    list ??= { lines: [], stack: [] };
    const { kind, level } = item.bullet;
    // Pop to this item's parent. CommonMark nests one level at a time, so an item deeper than
    // parent + 1 (or a first item that is already nested) renders one level in.
    let sibling: ListFrame | undefined;
    while ((list.stack[list.stack.length - 1]?.level ?? -1) >= level) sibling = list.stack.pop();
    const parentIndent = list.stack[list.stack.length - 1]?.indent ?? 0;
    const n = kind === "number" && sibling?.kind === "number" ? sibling.n + 1 : 1;
    const marker = kind === "number" ? `${n}. ` : kind === "check" ? "- [ ] " : "- ";
    const indent = parentIndent + (kind === "number" ? marker.length : 2);
    // An empty item right under its parent's text would read as "-", a heading underline.
    const firstChild = list.stack.length > 0 && sibling === undefined;
    const text = renderPara(item, { indent, footnotes }) || (firstChild ? "<!-- -->" : "");
    list.lines.push((" ".repeat(parentIndent) + marker + text).trimEnd());
    list.stack.push({ level, kind, n, indent });
  }
  endChunk();
  return chunks.join("\n\n");
}

function yamlValue(value: string): string {
  return /^[\p{L}\p{N}][\p{L}\p{N} .,'()&/_-]*$/u.test(value) ? value : JSON.stringify(value);
}

function renderFront(front: FrontMatter): string {
  return `---\ntitle: ${yamlValue(front.title)}\ngdoc: ${front.gdoc}\n---`;
}

// Unformatted: the caller runs Prettier over it (src/server/format.ts).
export function renderFile(lineMarkdown: string, front?: FrontMatter): string {
  const body = renderBody(lineItems(lineMarkdown));
  return `${[front ? renderFront(front) : "", body].filter(Boolean).join("\n\n")}\n`;
}

// ---------- parse: file markdown → items ----------

const FRONT_MATTER_RE = /^---\n[\s\S]*?\n---[ \t]*(\n|$)/;
const INLINE_ATOM_RE = /⟦([^⟦⟧⟪⟫]*)⟧|\[\^(\d+)\]/g;
const BLOCK_ATOM_RE = /^⟪([^⟦⟧⟪⟫]*)⟫$/;

type Style = { bold: boolean; italic: boolean; link: Link | null };
const PLAIN: Style = { bold: false, italic: false, link: null };

function plainText(node: Nodes): string {
  if ("value" in node) return node.value;
  if ("children" in node) return node.children.map(plainText).join("");
  return "";
}

// A footnote's number changes when another is added before it. A file read against the revision
// it was rendered from matches "[^3]" by number. Read against an older one (footnotesByText),
// "[^3]" is the footnote whose text its definition has, or a new footnote if none does.
export function parseFile(fileText: string, atoms: Atoms, footnotesByText = false): Item[] {
  const source = fileText.replace(/\r\n/g, "\n").replace(FRONT_MATTER_RE, "");
  const tree = fromMarkdown(source, {
    extensions: [gfmFootnote()],
    mdastExtensions: [gfmFootnoteFromMarkdown()],
  });
  const slice = (node: Nodes) =>
    source.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0);
  const oneLine = (text: string) => text.replace(/[ \t]*\n[ \t]*/g, " ");

  const squash = (text: string) => text.replace(/\s+/g, " ").trim();
  const definitions = new Map<string, string>();
  for (const node of tree.children)
    if (node.type === "footnoteDefinition")
      definitions.set(node.identifier, squash(node.children.map(plainText).join(" ")));

  // identifier → the existing footnote it refers to.
  const footnotes = new Map<string, AtomInline>(atoms.footnotes);
  if (footnotesByText) {
    const textOf = (atom: AtomInline) =>
      squash(FOOTNOTE_LABEL_RE.exec(atom.label)?.[2] ?? "") || EMPTY_FOOTNOTE;
    // Same text more than once: the first such definition is the first such footnote.
    const taken = new Set<AtomInline>();
    for (const [identifier, text] of definitions) {
      const match = [...atoms.footnotes.values()].find((a) => !taken.has(a) && textOf(a) === text);
      if (match) {
        taken.add(match);
        footnotes.set(identifier, match);
      } else footnotes.delete(identifier);
    }
  }

  const inlinesOf = (nodes: PhrasingContent[], style: Style): Inline[] =>
    nodes.flatMap((node): Inline[] => {
      const text = (value: string): TextInline => ({ kind: "text", text: value, ...style });
      switch (node.type) {
        case "text":
          return [text(oneLine(node.value))];
        case "emphasis":
          return inlinesOf(node.children, { ...style, italic: true });
        case "strong":
          return inlinesOf(node.children, { ...style, bold: true });
        case "link":
          return inlinesOf(node.children, { ...style, link: parseTarget(node.url) });
        case "break":
          return [text(SOFT_BREAK)];
        case "footnoteReference": {
          const existing = footnotes.get(node.identifier);
          if (existing) return [{ ...existing, docLen: -1 }];
          const fresh = definitions.get(node.identifier);
          if (fresh === undefined) return [text(slice(node))];
          return [{ ...text(NEW_FOOTNOTE_OPEN + fresh + NEW_FOOTNOTE_CLOSE), ...PLAIN }];
        }
        // Code spans, images, inline HTML and the rest have no Docs form: keep them as typed.
        default:
          return [text(oneLine(slice(node)))];
      }
    });

  // Placeholders and "[^3]" that name something in the base revision become atoms again.
  const withAtoms = (inlines: Inline[]): Inline[] =>
    inlines.flatMap((inline): Inline[] => {
      if (inline.kind !== "text") return [inline];
      const out: Inline[] = [];
      let at = 0;
      for (const m of inline.text.matchAll(INLINE_ATOM_RE)) {
        const atom =
          m[1] !== undefined
            ? atoms.inline.get(placeholderId(m[1]))
            : atoms.footnotes.get(m[2] ?? "");
        if (!atom) continue;
        out.push({ ...inline, text: inline.text.slice(at, m.index) }, { ...atom, docLen: -1 });
        at = m.index + m[0].length;
      }
      out.push({ ...inline, text: inline.text.slice(at) });
      return out;
    });

  const dropPrefix = (inlines: Inline[], length: number): Inline[] => {
    const [first, ...rest] = inlines;
    if (first?.kind !== "text") return inlines;
    return [{ ...first, text: first.text.slice(length) }, ...rest];
  };

  const paraFrom = (node: Paragraph | Heading, bullet: Bullet | null): Block => {
    let inlines = normalizeInlines(inlinesOf(node.children, PLAIN));
    let style: NamedStyle = "NORMAL_TEXT";
    let itemBullet = bullet;
    if (node.type === "heading") style = `HEADING_${node.depth}`;
    else {
      // Read the prefixes off the source, where an escaped "\% " or "\[ ]" is still different.
      const raw = slice(node);
      const check = /^\[[ xX]\]( |$)/.exec(raw);
      const title = /^(%{1,2}) /.exec(raw);
      if (bullet?.kind === "bullet" && check) {
        itemBullet = { ...bullet, kind: "check" };
        inlines = dropPrefix(inlines, check[0].length);
      } else if (title) {
        style = title[1] === "%" ? "TITLE" : "SUBTITLE";
        inlines = dropPrefix(inlines, title[0].length);
      }
      const [only] = inlines;
      const id = only?.kind === "text" ? BLOCK_ATOM_RE.exec(only.text)?.[1] : undefined;
      const blockId = id === undefined ? undefined : placeholderId(id);
      const label = blockId === undefined ? undefined : atoms.block.get(blockId);
      if (!bullet && inlines.length === 1 && blockId !== undefined && label !== undefined)
        return { kind: "blockAtom", id: blockId, label, docLen: -1 };
    }
    return {
      kind: "para",
      style,
      bullet: itemBullet,
      inlines: normalizeInlines(withAtoms(inlines)),
    };
  };

  // Markdown with no Docs form (code blocks, quotes, tables, raw HTML): each source line becomes
  // a paragraph of literal text.
  const literal = (node: Nodes): Item[] =>
    slice(node)
      .split("\n")
      .map((line) => ({
        kind: "para" as const,
        style: "NORMAL_TEXT" as const,
        bullet: null,
        inlines: normalizeInlines([{ kind: "text", text: line.trimEnd(), ...PLAIN }]),
      }));

  const comment = (value: string): Item[] | null => {
    const trimmed = value.trim();
    if (!trimmed.startsWith("<!--") || !trimmed.endsWith("-->")) return null;
    if (trimmed.indexOf("-->") !== trimmed.length - 3) return null;
    // Prettier directives (around conflict markers, conflictSegments) aren't notes.
    if (/^<!--\s*prettier-ignore/.test(trimmed)) return [];
    const lines = trimmed.slice(4, -3).split("\n");
    lines[0] = (lines[0] ?? "").replace(/^ /, "");
    lines[lines.length - 1] = (lines[lines.length - 1] ?? "").trimEnd();
    // "<!-- -->" only holds an empty list item open (renderBody).
    if (lines.join("") === "") return [];
    return [{ kind: "note", lines }];
  };

  const listItems = (list: List, level: number): Item[] => {
    const kind: ListKind = list.ordered ? "number" : "bullet";
    return list.children.flatMap((item) => {
      const [first, ...rest] = item.children;
      const out: Item[] = [];
      if (first?.type === "paragraph" || first?.type === "heading")
        out.push(paraFrom(first, { kind, level }));
      else {
        out.push({ kind: "para", style: "NORMAL_TEXT", bullet: { kind, level }, inlines: [] });
        if (first) rest.unshift(first);
      }
      for (const child of rest) out.push(...blockItems(child, level + 1));
      return out;
    });
  };

  const blockItems = (node: RootContent, listLevel: number): Item[] => {
    switch (node.type) {
      case "paragraph":
      case "heading":
        return [paraFrom(node, null)];
      case "list":
        return listItems(node, listLevel);
      case "html":
        return comment(node.value) ?? literal(node);
      case "footnoteDefinition":
        return [];
      default:
        return literal(node);
    }
  };

  return tree.children.flatMap((node) => blockItems(node, 0));
}

// ---------- lens: the base revision as the file shows it ----------

// One or more items of the base revision and the file items they parse back to. Almost always
// one of each; a group when a stretch of the base doesn't survive the round trip item for item.
type Unit = {
  keys: string[]; // the file items, as keyOf
  source: Item[]; // the exact base items
  gap: Item[]; // base items hidden after them (blank paragraphs)
};

export type Lens = {
  line: string;
  units: Unit[];
  leading: Item[]; // hidden items before the first unit
  atoms: Atoms;
  lossy: number; // units the file shows differently from the base (for logs)
};

// fileText must be Prettier's output for renderFile(lineMarkdown).
export function buildLens(lineMarkdown: string, fileText: string): Lens {
  const items = lineItems(lineMarkdown);
  const atoms = collectAtoms(items);
  const leading: Item[] = [];
  const visible: { item: Item; gap: Item[] }[] = [];
  for (const item of items) {
    if (isBlank(item)) (visible[visible.length - 1]?.gap ?? leading).push(item);
    else visible.push({ item, gap: [] });
  }
  const fileKeys = parseFile(fileText, atoms).map(keyOf);
  const baseKeys = visible.map((v) => keyOf(v.item));
  const units: Unit[] = [];
  if (fileKeys.length === visible.length) {
    visible.forEach((v, i) => {
      units.push({ keys: [fileKeys[i] ?? ""], source: [v.item], gap: v.gap });
    });
  } else {
    // The counts differ, so pair up what matches and group the stretches in between. Compared
    // without whitespace or emphasis markers: those are what the file most often loses.
    const loose = (key: string) => key.replace(/[\s*]+/g, "");
    let at = 0;
    let fileAt = 0;
    for (const run of diffComm(baseKeys.map(loose), fileKeys.map(loose))) {
      if (run.common) {
        for (const _ of run.common) {
          const v = visible[at++];
          const key = fileKeys[fileAt++] ?? "";
          if (v) units.push({ keys: [key], source: [v.item], gap: v.gap });
        }
        continue;
      }
      const sources = visible.slice(at, at + run.buffer1.length);
      at += run.buffer1.length;
      const keys = fileKeys.slice(fileAt, fileAt + run.buffer2.length);
      fileAt += run.buffer2.length;
      const source = sources.flatMap((v, i) =>
        i < sources.length - 1 ? [v.item, ...v.gap] : [v.item],
      );
      const gap = sources[sources.length - 1]?.gap ?? [];
      if (keys.length > 0) units.push({ keys, source, gap });
      // In the base but not in the file at all: keep it out of sight, after what precedes it.
      else (units[units.length - 1]?.gap ?? leading).push(...source, ...gap);
    }
  }
  const lossy = units.filter((u) => u.keys.join("\n") !== u.source.map(keyOf).join("\n")).length;
  return { line: lineMarkdown, units, leading, atoms, lossy };
}

type Slot = { items: Item[]; gap: Item[] };

function isListItem(item: Item | undefined): boolean {
  return item?.kind === "para" && item.bullet !== null;
}

function wordsOf(items: Item[]): Set<string> {
  const text = items
    .map((item) =>
      item.kind === "note"
        ? item.lines.join(" ")
        : item.kind === "para"
          ? item.inlines.map((inline) => (inline.kind === "text" ? inline.text : "")).join("")
          : item.id,
    )
    .join(" ");
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

// For each of `added`, the index in `old` of the item it replaces, or -1 for a new one. First
// the longest in-order pairing in which every pair shares at least half its words, then the
// leftovers between those pairs one for one.
function pairUp(old: Set<string>[], added: Set<string>[]): number[] {
  const alike = (i: number, j: number) => {
    const a = old[i];
    const b = added[j];
    if (!a || !b || a.size === 0 || b.size === 0) return false;
    let shared = 0;
    for (const word of a) if (b.has(word)) shared++;
    return shared / Math.min(a.size, b.size) >= 0.5;
  };
  // best[i][j]: most pairs using old[i..] and added[j..].
  const best = Array.from({ length: old.length + 1 }, () =>
    new Array<number>(added.length + 1).fill(0),
  );
  const at = (i: number, j: number) => best[i]?.[j] ?? 0;
  for (let i = old.length - 1; i >= 0; i--)
    for (let j = added.length - 1; j >= 0; j--)
      (best[i] as number[])[j] = Math.max(
        at(i + 1, j),
        at(i, j + 1),
        alike(i, j) ? at(i + 1, j + 1) + 1 : 0,
      );
  const pairs = new Array<number>(added.length).fill(-1);
  for (let i = 0, j = 0; i < old.length && j < added.length; ) {
    if (alike(i, j) && at(i, j) === at(i + 1, j + 1) + 1) pairs[j++] = i++;
    else if (at(i + 1, j) >= at(i, j + 1)) i++;
    else j++;
  }
  // Leftovers: up to the next similar pair's old item, in order.
  let free = 0; // first old item not yet paired
  added.forEach((_, j) => {
    const paired = pairs[j] ?? -1;
    if (paired !== -1) {
      free = paired + 1;
      return;
    }
    const limit = pairs.slice(j).find((p) => p !== -1) ?? old.length;
    if (free < limit) pairs[j] = free++;
  });
  return pairs;
}

// The line-dialect markdown of the base revision with the file's edits applied.
// Markdown drops the whitespace at the end of a paragraph, and Docs paragraphs often have some.
// A rewritten paragraph keeps what the one it replaces had, so the edit doesn't also delete it.
function keepTrailingSpace(item: Item, replaced: Item[]): Item {
  const [old] = replaced;
  if (replaced.length !== 1 || old?.kind !== "para" || item.kind !== "para") return item;
  const last = old.inlines[old.inlines.length - 1];
  const space = last?.kind === "text" ? (/\s+$/.exec(last.text)?.[0] ?? "") : "";
  if (space === "" || item.inlines.length === 0) return item;
  const tail: TextInline = { kind: "text", text: space, bold: false, italic: false, link: null };
  return { ...item, inlines: normalizeInlines([...item.inlines, tail]) };
}

// How each paragraph of these revisions looks in the file → its exact source. Earlier lenses
// win, so pass the newest first.
export function knownSources(lenses: Lens[]): Map<string, Item> {
  const known = new Map<string, Item>();
  for (const lens of lenses)
    for (const unit of lens.units) {
      const [key] = unit.keys;
      const [source] = unit.source;
      if (unit.keys.length === 1 && unit.source.length === 1 && key !== undefined && source)
        if (!known.has(key)) known.set(key, source);
    }
  return known;
}

// `known` maps how other revisions' paragraphs look in the file to their exact source
// (knownSources), so a paragraph the file has in another revision's form comes back exactly.
export type Applied = { line: string; changed: boolean };

export function applyFile(lens: Lens, fileText: string, known?: Map<string, Item>): Applied {
  const parsed = parseFile(fileText, lens.atoms, known !== undefined);
  const freshKeys = parsed.map(keyOf);
  const exact = new Set<Item>(); // items taken from `known`
  const fresh = parsed.map((item, n) => {
    const source = known?.get(freshKeys[n] ?? "");
    if (source) exact.add(source);
    return source ?? item;
  });
  const lensKeys = lens.units.flatMap((unit) => unit.keys);
  // match[i]: where lens key i is in the file, or -1.
  const match = new Array<number>(lensKeys.length).fill(-1);
  let i = 0;
  let j = 0;
  for (const run of diffComm(lensKeys, freshKeys)) {
    if (run.common) for (const _ of run.common) match[i++] = j++;
    else {
      i += run.buffer1.length;
      j += run.buffer2.length;
    }
  }
  if (fresh.length === lensKeys.length && match.every((m) => m !== -1))
    return { line: lens.line, changed: false };

  const slots: Slot[] = [];
  // Blank paragraphs follow the same rhythm as around the edit: a replaced paragraph keeps the
  // blanks after it, an inserted one gets as many as the paragraph before it has (none between
  // two list items), and a deleted one hands its blanks to the paragraph before.
  const insert = (item: Item) => {
    const prev = slots[slots.length - 1];
    if (!prev) slots.push({ items: [item], gap: [] });
    else if (item.kind === "note") prev.items.push(item);
    else if (isListItem(prev.items[prev.items.length - 1]) && isListItem(item)) {
      slots.push({ items: [item], gap: prev.gap });
      prev.gap = [];
    } else slots.push({ items: [item], gap: prev.gap.filter(isBlank).map(() => BLANK) });
  };
  const drop = (old: Unit) => {
    const prev = slots[slots.length - 1];
    if (prev && old.gap.length > prev.gap.length) prev.gap = [...old.gap];
  };
  // A stretch of the base that the file replaced. Pair each new item with the old one it most
  // likely rewrites, so "added a bullet and reworded the paragraph after it" isn't read as
  // "turned the paragraph into a bullet and added a paragraph".
  const replace = (dropped: Unit[], added: Item[]) => {
    const pairs = pairUp(
      dropped.map((unit) => wordsOf(unit.source)),
      added.map((item) => wordsOf([item])),
    );
    let next = 0; // first old unit not yet placed
    added.forEach((item, n) => {
      const old = pairs[n] ?? -1;
      if (old === -1) {
        insert(item);
        return;
      }
      for (; next < old; next++) drop(dropped[next] as Unit);
      const unit = dropped[old] as Unit;
      const kept = exact.has(item) ? item : keepTrailingSpace(item, unit.source);
      slots.push({ items: [kept], gap: [...unit.gap] });
      next = old + 1;
    });
    for (; next < dropped.length; next++) drop(dropped[next] as Unit);
  };

  let key = 0; // index of the unit's first lens key
  let consumed = 0; // file items already placed
  let dropped: Unit[] = [];
  for (const unit of lens.units) {
    const first = match[key] ?? -1;
    const kept = first !== -1 && unit.keys.every((_, n) => match[key + n] === first + n);
    key += unit.keys.length;
    if (!kept) {
      dropped.push(unit);
      continue;
    }
    replace(dropped, fresh.slice(consumed, first));
    dropped = [];
    slots.push({ items: [...unit.source], gap: [...unit.gap] });
    consumed = first + unit.keys.length;
  }
  replace(dropped, fresh.slice(consumed));

  const items = [...lens.leading, ...slots.flatMap((slot) => [...slot.items, ...slot.gap])];
  return { line: itemsToLine(items), changed: true };
}

// ---------- conflicts ----------

// A file with conflict markers is waiting for Robbie; nothing syncs until they're gone.
export function hasFileConflict(fileText: string): boolean {
  return /^(<<<<<<<|>>>>>>>)( |$)/m.test(fileText);
}

export type Segment = { ok: string[] } | { mine: string[]; theirs: string[] };

// Split merge3's output (line dialect, with conflict markers) so each side of each conflict can
// be rendered to the file dialect on its own.
export function conflictSegments(merged: string): Segment[] {
  const segments: Segment[] = [];
  let ok: string[] = [];
  let conflict: { mine: string[]; base: string[]; theirs: string[] } | null = null;
  let side: "mine" | "base" | "theirs" = "mine";
  for (const line of merged.split("\n")) {
    if (line === MARKER_MINE) {
      if (ok.length > 0) segments.push({ ok });
      ok = [];
      conflict = { mine: [], base: [], theirs: [] };
      side = "mine";
    } else if (conflict && line === MARKER_BASE) side = "base";
    else if (conflict && line === MARKER_SPLIT) side = "theirs";
    else if (conflict && line === MARKER_THEIRS) {
      segments.push({ mine: conflict.mine, theirs: conflict.theirs });
      conflict = null;
    } else (conflict ? conflict[side] : ok).push(line);
  }
  if (ok.length > 0) segments.push({ ok });
  return segments;
}

// ---------- stale buffers ----------

type Hunk = { start: number; end: number; content: string[] }; // lines [start, end) of the base

function hunks(base: string[], changed: string[]): Hunk[] {
  return diffIndices(base, changed).map((d) => ({
    start: d.buffer1[0],
    end: d.buffer1[0] + d.buffer1[1],
    content: d.buffer2Content,
  }));
}

function overlaps(a: Hunk, b: Hunk): boolean {
  if (a.start === a.end || b.start === b.end) return a.start <= b.end && b.start <= a.end;
  return a.start < b.end && b.start < a.end;
}

function containsRun(lines: string[], run: string[]): boolean {
  if (run.length === 0) return true;
  return lines.some((_, at) => run.every((line, n) => lines[at + n] === line));
}

// VS Code only reloads a file that changed on disk when its buffer has no unsaved edits. If the
// mirror wrote a remote change while Robbie was mid-edit, his next save is his old buffer plus
// his edits, which read against the current base looks like he deleted the remote change.
//
// history: the version his editor last saved, then every version the mirror has written since
// (oldest first; the last is the current base). Returns the index of the version to read his
// file against: an earlier one when the file shows none of the changes made since it. A file
// that shows some of them was reloaded, and whatever it lacks he took out himself. `missing`
// names the changes the file lacks, so the caller can tell a save that reverts the same ones
// again (he means it) from another stale buffer.
export function editedFrom(
  history: { line: string; lens: Lens }[],
  fileText: string,
  resurrected: ReadonlySet<string>,
): { index: number; missing: string[]; applied: Applied } {
  const current = history.length - 1;
  const base = history[current] as { line: string; lens: Lens };
  const fresh = {
    index: current,
    missing: [] as string[],
    applied: applyFile(base.lens, fileText),
  };
  let found = fresh;
  for (let k = current - 1; k >= 0; k--) {
    const version = history[k];
    if (!version) break;
    const origin = version.line.split("\n");
    // Read against an old version, the file holds later versions' paragraphs as the file shows
    // them. Take those back exactly, or they'd look like his own slightly different edits.
    const later = history.slice(k + 1).map((v) => v.lens);
    const applied = applyFile(version.lens, fileText, knownSources(later.reverse()));
    const mine = hunks(origin, applied.line.split("\n"));
    const theirs = hunks(origin, base.line.split("\n"));
    const missing: string[] = [];
    let shown = false;
    for (const change of theirs) {
      const touched = mine.filter((hunk) => overlaps(hunk, change));
      if (touched.length === 0) missing.push(change.content.join("\n"));
      else if (touched.some((hunk) => containsRun(hunk.content, change.content))) shown = true;
    }
    if (shown || theirs.length === 0) break;
    found = { index: k, missing, applied };
  }
  if (found.missing.length > 0 && found.missing.every((change) => resurrected.has(change)))
    return fresh;
  return found;
}
