// Docs API JSON (documents.get with includeTabsContent=true, suggestionsViewMode=
// SUGGESTIONS_INLINE) → Block[] for one tab.
//
// Invariant this file guarantees (and asserts): laying the blocks out flat, with each Para
// contributing its text + "\n" and each atom contributing docLen chars, reproduces the tab
// body's index space starting at index 1. The planner relies on that to turn text diffs into
// Docs indices without any other lookups.

import type { TabInfo } from "./api.ts";
import {
  type Block,
  type Bullet,
  type Inline,
  type Link,
  type ListKind,
  NAMED_STYLES,
  type NamedStyle,
  normalizeInlines,
} from "./model.ts";

// Minimal slices of the Docs API schema that we read.
type DocsLinkJson = {
  url?: string;
  tabId?: string;
  headingId?: string;
  bookmarkId?: string;
  heading?: { id: string; tabId?: string };
  bookmark?: { id: string; tabId?: string };
};
type TextStyleJson = { bold?: boolean; italic?: boolean; link?: DocsLinkJson };
type ParagraphElementJson = {
  startIndex?: number;
  endIndex: number;
  textRun?: {
    content: string;
    textStyle?: TextStyleJson;
    suggestedInsertionIds?: string[];
    suggestedDeletionIds?: string[];
  };
  inlineObjectElement?: { inlineObjectId: string };
  person?: { personId: string; personProperties?: { name?: string; email?: string } };
  richLink?: { richLinkId: string; richLinkProperties?: { title?: string; uri?: string } };
  footnoteReference?: { footnoteId: string; footnoteNumber?: string };
  horizontalRule?: object;
  pageBreak?: object;
  columnBreak?: object;
  autoText?: { type?: string };
  equation?: object;
  dateElement?: { dateId?: string; dateElementProperties?: { displayText?: string } };
  [other: string]: unknown;
};
type FootnotesJson = Record<string, { content?: unknown }>;
type ParagraphJson = {
  elements: ParagraphElementJson[];
  paragraphStyle?: { namedStyleType?: string };
  bullet?: { listId: string; nestingLevel?: number };
};
type StructuralElementJson = {
  startIndex?: number;
  endIndex: number;
  paragraph?: ParagraphJson;
  table?: { rows: number; columns: number; tableRows?: unknown[] };
  tableOfContents?: object;
  sectionBreak?: object;
};
type NestingLevelJson = { glyphType?: string; glyphSymbol?: string };
export type DocsTabJson = {
  tabProperties: { tabId: string; title?: string; index?: number; nestingLevel?: number };
  documentTab?: {
    body: { content: StructuralElementJson[] };
    footnotes?: FootnotesJson;
    lists?: Record<string, { listProperties?: { nestingLevels?: NestingLevelJson[] } }>;
  };
  childTabs?: DocsTabJson[];
};
export type DocsDocumentJson = {
  documentId: string;
  title: string;
  revisionId: string;
  tabs?: DocsTabJson[];
};

export function flattenTabs(doc: DocsDocumentJson): { info: TabInfo; tab: DocsTabJson }[] {
  const out: { info: TabInfo; tab: DocsTabJson }[] = [];
  const walk = (tabs: DocsTabJson[] | undefined, depth: number) => {
    for (const tab of tabs ?? []) {
      const p = tab.tabProperties;
      out.push({ info: { tabId: p.tabId, title: p.title ?? "Untitled tab", depth }, tab });
      walk(tab.childTabs, depth + 1);
    }
  };
  walk(doc.tabs, 0);
  return out;
}

const NUMBERED_GLYPHS = new Set([
  "DECIMAL",
  "ZERO_DECIMAL",
  "UPPER_ALPHA",
  "ALPHA",
  "UPPER_ROMAN",
  "ROMAN",
]);

function listKind(tab: DocsTabJson, listId: string, level: number): ListKind {
  const nesting = tab.documentTab?.lists?.[listId]?.listProperties?.nestingLevels?.[level];
  if (nesting?.glyphType && NUMBERED_GLYPHS.has(nesting.glyphType)) return "number";
  if (nesting?.glyphSymbol) return "bullet";
  // Checklists have neither a numbered glyph type nor a glyph symbol.
  return "check";
}

function normalizeLink(link: DocsLinkJson | undefined): Link | null {
  if (!link) return null;
  if (link.url !== undefined) return { url: link.url };
  if (link.heading) return { heading: dropUndefined(link.heading) };
  if (link.headingId) return { heading: dropUndefined({ id: link.headingId, tabId: link.tabId }) };
  if (link.bookmark) return { bookmark: dropUndefined(link.bookmark) };
  if (link.bookmarkId)
    return { bookmark: dropUndefined({ id: link.bookmarkId, tabId: link.tabId }) };
  if (link.tabId) return { tabId: link.tabId };
  return null;
}

function dropUndefined<T extends { id: string; tabId?: string }>(
  x: T,
): { id: string; tabId?: string } {
  return x.tabId === undefined ? { id: x.id } : { id: x.id, tabId: x.tabId };
}

function cleanLabel(label: string, max = 40): string {
  const flat = label.replace(/[⟦⟧⟪⟫\n\v]/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// FNV-1a, base36. Only used to give tables an id that survives unrelated edits elsewhere.
function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36).slice(0, 6);
}

function deepText(value: unknown): string {
  if (typeof value !== "object" || value === null) return "";
  if (Array.isArray(value)) return value.map(deepText).join("");
  const obj = value as Record<string, unknown>;
  if (typeof obj.content === "string") return obj.content;
  return Object.values(obj).map(deepText).join("");
}

// Describe a non-text paragraph element as (id base, label).
function describeElement(
  el: ParagraphElementJson,
  footnotes: FootnotesJson,
): { base: string; label: string } {
  if (el.inlineObjectElement)
    return { base: `img:${el.inlineObjectElement.inlineObjectId}`, label: "image" };
  if (el.person) {
    const p = el.person.personProperties;
    return { base: `person:${el.person.personId}`, label: `@${p?.name ?? p?.email ?? "person"}` };
  }
  if (el.richLink) {
    const p = el.richLink.richLinkProperties;
    return { base: `chip:${el.richLink.richLinkId}`, label: p?.title ?? p?.uri ?? "link chip" };
  }
  if (el.footnoteReference) {
    const { footnoteId, footnoteNumber } = el.footnoteReference;
    const text = deepText(footnotes[footnoteId]?.content).trim();
    return { base: `fn:${footnoteId}`, label: `footnote ${footnoteNumber ?? ""}: ${text}` };
  }
  if (el.horizontalRule) return { base: "hr", label: "horizontal rule" };
  if (el.pageBreak) return { base: "pagebreak", label: "page break" };
  if (el.columnBreak) return { base: "colbreak", label: "column break" };
  if (el.autoText)
    return { base: "autotext", label: (el.autoText.type ?? "auto text").toLowerCase() };
  if (el.equation) return { base: "eq", label: "equation" };
  if (el.dateElement)
    return {
      base: `date:${el.dateElement.dateId ?? "?"}`,
      label: el.dateElement.dateElementProperties?.displayText ?? "date",
    };
  const key = Object.keys(el).find((k) => k !== "startIndex" && k !== "endIndex") ?? "unknown";
  return { base: `el:${key}`, label: key };
}

export class DocShapeError extends Error {}

export function tabToBlocks(tab: DocsTabJson): Block[] {
  const content = tab.documentTab?.body.content ?? [];
  const blocks: Block[] = [];
  const seen = new Map<string, number>();
  const uniqueId = (base: string) => {
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}~${n + 1}`;
  };

  // flatPos tracks where the next block starts in body index space minus 1.
  let flatPos = 0;
  content.forEach((el, i) => {
    const start = el.startIndex ?? 0;
    const len = el.endIndex - start;
    if (i === 0 && el.sectionBreak) {
      if (el.endIndex !== 1)
        throw new DocShapeError(`leading section break ends at ${el.endIndex}`);
      return;
    }
    if (start !== flatPos + 1)
      throw new DocShapeError(`element ${i} starts at ${start}, expected ${flatPos + 1}`);
    flatPos += len;

    if (el.paragraph) {
      blocks.push(paragraphToBlock(tab, el.paragraph, uniqueId));
      return;
    }
    if (el.table) {
      const id = uniqueId(`table:${shortHash(deepText(el.table.tableRows))}`);
      blocks.push({
        kind: "blockAtom",
        id,
        label: `table ${el.table.rows}×${el.table.columns}`,
        docLen: len,
      });
      return;
    }
    if (el.tableOfContents) {
      blocks.push({
        kind: "blockAtom",
        id: uniqueId("toc"),
        label: "table of contents",
        docLen: len,
      });
      return;
    }
    if (el.sectionBreak) {
      blocks.push({
        kind: "blockAtom",
        id: uniqueId("section"),
        label: "section break",
        docLen: len,
      });
      return;
    }
    throw new DocShapeError(`unknown structural element at index ${start}`);
  });
  return blocks;
}

function paragraphToBlock(
  tab: DocsTabJson,
  paragraph: ParagraphJson,
  uniqueId: (base: string) => string,
): Block {
  const rawStyle = paragraph.paragraphStyle?.namedStyleType ?? "NORMAL_TEXT";
  const style: NamedStyle = (NAMED_STYLES as readonly string[]).includes(rawStyle)
    ? (rawStyle as NamedStyle)
    : "NORMAL_TEXT";
  let bullet: Bullet | null = null;
  if (paragraph.bullet) {
    const level = paragraph.bullet.nestingLevel ?? 0;
    bullet = { kind: listKind(tab, paragraph.bullet.listId, level), level };
  }

  const inlines: Inline[] = [];
  paragraph.elements.forEach((el, i) => {
    const len = el.endIndex - (el.startIndex ?? 0);
    const isLast = i === paragraph.elements.length - 1;
    const run = el.textRun;
    if (run && !run.suggestedInsertionIds && !run.suggestedDeletionIds) {
      let text = run.content;
      if (text.length !== len)
        throw new DocShapeError(`text run length ${text.length} != index span ${len}`);
      if (isLast) {
        if (!text.endsWith("\n")) throw new DocShapeError("paragraph does not end with newline");
        text = text.slice(0, -1);
      }
      if (text.includes("\n")) throw new DocShapeError("newline inside a paragraph");
      inlines.push({
        kind: "text",
        text,
        bold: run.textStyle?.bold === true,
        italic: run.textStyle?.italic === true,
        link: normalizeLink(run.textStyle?.link),
      });
      return;
    }
    let base: string;
    let label: string;
    if (run) {
      const ins = run.suggestedInsertionIds?.[0];
      base = `sugg:${ins ?? run.suggestedDeletionIds?.[0]}`;
      label = `${ins ? "+" : "−"}${run.content}`;
    } else {
      ({ base, label } = describeElement(el, tab.documentTab?.footnotes ?? {}));
    }
    // A suggestion that swallows the paragraph's own newline would break the
    // "paragraph text + \n" layout; refuse rather than guess.
    if (isLast) throw new DocShapeError("paragraph ends in a non-text element");
    // Footnote labels show the whole note: it's the only place its text is visible.
    const max = base.startsWith("fn:") ? 500 : 40;
    inlines.push({ kind: "atom", id: uniqueId(base), label: cleanLabel(label, max), docLen: len });
  });
  return { kind: "para", style, bullet, inlines: normalizeInlines(inlines) };
}
