// Cosmetic markdown styling for the gvim dialect (docs/markdown-format.md), plus placeholder
// protection. Markers stay real, visible text (dimmed) so vim motions move over them.
import { EditorState, type Extension, type Range, type Text } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import diff from "fast-diff";
import { NEW_FOOTNOTE_RE } from "../core/footnotes.ts";
import { MARKER_BASE, MARKER_MINE, MARKER_SPLIT, MARKER_THEIRS } from "../core/merge.ts";
import { isNoteLine } from "../core/notes.ts";
import { PLACEHOLDER_RE } from "../core/placeholders.ts";

const dim = Decoration.mark({ class: "md-dim" });
const chip = Decoration.mark({ class: "md-chip", inclusiveStart: false, inclusiveEnd: false });
const link = Decoration.mark({ class: "md-link" });
const bold = Decoration.mark({ class: "md-b" });
const italic = Decoration.mark({ class: "md-i" });
const boldItalic = Decoration.mark({ class: "md-b md-i" });

const STYLE_CLASS: Record<string, string> = {
  "# ": "md-h1",
  "## ": "md-h2",
  "### ": "md-h3",
  "#### ": "md-h4",
  "##### ": "md-h5",
  "###### ": "md-h6",
  "% ": "md-title",
  "%% ": "md-subtitle",
};
const lineDecos = new Map<string, Decoration>();
function lineDeco(cls: string): Decoration {
  let deco = lineDecos.get(cls);
  if (!deco) {
    deco = Decoration.line({ class: cls });
    lineDecos.set(cls, deco);
  }
  return deco;
}

// List indent + marker, then paragraph style. The list indent only counts before a marker.
const BLOCK_PREFIX_RE = /^(?:(?: {2})*(?:- \[ \] |- |\d+\. ))?(#{1,6} |%% |% )?/;
const LIST_RE = /^(?: {2})*(- \[ \] |- |\d+\. )/;
const LINK_RE = /\[((?:[^\]\\\n]|\\.)*)\]\(((?:[^)\\\n]|\\.)*)\)/y;
const PLACEHOLDER_AT = new RegExp(PLACEHOLDER_RE.source, "y");
const NEW_FOOTNOTE_AT = new RegExp(NEW_FOOTNOTE_RE.source, "y");
const newFootnote = Decoration.mark({ class: "md-fn-new" });
const ESCAPABLE = /[!-/:-@[-`{-~⟦⟧⟪⟫]/;

function continues(lineText: string): boolean {
  let slashes = 0;
  for (let i = lineText.length - 1; i >= 0 && lineText[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

// Decorations for one paragraph (one or more buffer lines joined by trailing `\`).
function decorateParagraph(
  doc: Text,
  firstLine: number,
  lastLine: number,
  out: Range<Decoration>[],
  chips: Range<Decoration>[],
): void {
  const from = doc.line(firstLine).from;
  const text = doc.sliceString(from, doc.line(lastLine).to);
  if (isNoteLine(text)) {
    out.push(lineDeco("md-note").range(from)); // local note, never synced (core/notes.ts)
    return;
  }

  const prefix = BLOCK_PREFIX_RE.exec(text)?.[0] ?? "";
  const list = LIST_RE.exec(text);
  if (list) {
    const markerStart = list[0].length - (list[1]?.length ?? 0);
    out.push(dim.range(from + markerStart, from + list[0].length));
  }
  const style = BLOCK_PREFIX_RE.exec(text)?.[1];
  if (style) {
    out.push(dim.range(from + prefix.length - style.length, from + prefix.length));
    const cls = STYLE_CLASS[style];
    if (cls) {
      for (let n = firstLine; n <= lastLine; n++) out.push(lineDeco(cls).range(doc.line(n).from));
    }
  }

  let isBold = false;
  let isItalic = false;
  let lastOpen = -1; // where the most recent star run turned styling on
  let segStart = prefix.length;
  let linkTextEnd = -1;
  let linkEnd = -1;
  const flush = (end: number) => {
    if (end > segStart && (isBold || isItalic)) {
      const deco = isBold && isItalic ? boldItalic : isBold ? bold : italic;
      out.push(deco.range(from + segStart, from + end));
    }
  };

  let i = prefix.length;
  while (i < text.length) {
    if (i === linkTextEnd) {
      flush(i);
      i = linkEnd;
      segStart = i;
      linkTextEnd = -1;
      continue;
    }
    const c = text[i] as string;
    if (c === "\\") {
      const next = text[i + 1];
      if (next !== undefined && ESCAPABLE.test(next)) {
        out.push(dim.range(from + i, from + i + 1));
        i += 2;
      } else {
        if (next === "\n" || next === undefined) out.push(dim.range(from + i, from + i + 1));
        i += 1;
      }
      continue;
    }
    if (c === "⟦" || c === "⟪") {
      PLACEHOLDER_AT.lastIndex = i;
      const m = PLACEHOLDER_AT.exec(text);
      if (m) {
        flush(i);
        const range = chip.range(from + i, from + i + m[0].length);
        out.push(range);
        chips.push(range);
        i += m[0].length;
        segStart = i;
        continue;
      }
    }
    if (c === "^" && text[i + 1] === "[" && linkTextEnd === -1) {
      NEW_FOOTNOTE_AT.lastIndex = i;
      const m = NEW_FOOTNOTE_AT.exec(text);
      if (m) {
        flush(i);
        out.push(newFootnote.range(from + i, from + i + m[0].length));
        i += m[0].length;
        segStart = i;
        continue;
      }
    }
    if (c === "[" && linkTextEnd === -1) {
      LINK_RE.lastIndex = i;
      const m = LINK_RE.exec(text);
      if (m) {
        linkTextEnd = i + 1 + (m[1]?.length ?? 0);
        linkEnd = i + m[0].length;
        out.push(dim.range(from + i, from + i + 1));
        if (linkTextEnd > i + 1) out.push(link.range(from + i + 1, from + linkTextEnd));
        out.push(dim.range(from + linkTextEnd, from + linkEnd));
        flush(i);
        i += 1;
        segStart = i;
        continue;
      }
    }
    if (c === "*") {
      let run = 1;
      while (text[i + run] === "*") run++;
      if (run <= 3) {
        flush(i);
        out.push(dim.range(from + i, from + i + run));
        if (run !== 1) isBold = !isBold;
        if (run !== 2) isItalic = !isItalic;
        if (isBold || isItalic) lastOpen = i;
        segStart = i + run;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  flush(text.length);
  lintParagraph(text, from, isBold || isItalic ? lastOpen : -1, out);
}

// Markdown that looks fine here but wrong in Docs, where collaborators see the result.
// Warnings only (red wavy underline, reason on hover); saves still go through.
const LINT_RES: [RegExp, string][] = [
  [
    /(?<![\\\w])_[^_\s][^_\n]*_(?!\w)/g,
    "underscores aren't italic here: Docs shows them literally (use *x*)",
  ],
  [/`[^`\n]+`/g, "backticks aren't code here: Docs shows them literally"],
];
const lintMarks = new Map<string, Decoration>();
function lintMark(message: string): Decoration {
  let deco = lintMarks.get(message);
  if (!deco) {
    deco = Decoration.mark({ class: "md-lint", attributes: { title: message } });
    lintMarks.set(message, deco);
  }
  return deco;
}

function lintParagraph(text: string, from: number, unclosedAt: number, out: Range<Decoration>[]) {
  if (unclosedAt !== -1) {
    let end = unclosedAt;
    while (text[end] === "*") end++;
    const what = end - unclosedAt === 1 ? "*" : "**";
    out.push(
      lintMark(`unclosed ${what}: the rest of the paragraph is styled in Docs`).range(
        from + unclosedAt,
        from + end,
      ),
    );
  }
  for (const [re, message] of LINT_RES)
    for (const m of text.matchAll(re))
      if (!/[⟦⟧⟪⟫]/.test(m[0]))
        out.push(lintMark(message).range(from + m.index, from + m.index + m[0].length));
}

// Conflict hunks: a class per line (marker lines plus the lines of each section), and
// character-level marks from diffing each side against base, so the actual difference stands
// out inside paragraphs that are otherwise identical.
type Conflicts = { lines: Map<number, string>; marks: Range<Decoration>[] };
type Span = { from: number; to: number };

const added = Decoration.mark({ class: "md-conf-added" });
const removed = Decoration.mark({ class: "md-conf-removed" });

function scanConflicts(doc: Text): Conflicts {
  const lines = new Map<number, string>();
  const marks: Range<Decoration>[] = [];
  let section: string | null = null;
  let hunk: Partial<Record<"mine" | "base" | "theirs", Span>> = {};
  let sectionStart = 0;
  let n = 0;
  let pos = 0; // start of the current line
  // Section text runs from the line after its marker to the end of the line before this one.
  const close = (key: "mine" | "base" | "theirs") => {
    hunk[key] = { from: sectionStart, to: Math.max(sectionStart, pos - 1) };
  };
  for (const line of doc.iterLines()) {
    n++;
    const next = pos + line.length + 1;
    if (line === MARKER_MINE) {
      section = "md-conf-mine";
      hunk = {};
      lines.set(n, "md-conf-marker md-conf-mine");
      sectionStart = next;
    } else if (line === MARKER_BASE && section === "md-conf-mine") {
      close("mine");
      section = "md-conf-base";
      lines.set(n, "md-conf-marker md-conf-base");
      sectionStart = next;
    } else if (line === MARKER_SPLIT && section) {
      close(section === "md-conf-base" ? "base" : "mine");
      section = "md-conf-theirs";
      lines.set(n, "md-conf-marker md-conf-theirs");
      sectionStart = next;
    } else if (line === MARKER_THEIRS && section === "md-conf-theirs") {
      close("theirs");
      lines.set(n, "md-conf-marker md-conf-theirs");
      section = null;
      marks.push(...hunkMarks(doc, hunk));
    } else if (section) {
      lines.set(n, section);
    }
    pos = next;
  }
  return { lines, marks };
}

function hunkMarks(doc: Text, hunk: Partial<Record<"mine" | "base" | "theirs", Span>>) {
  const { mine, base, theirs } = hunk;
  if (!mine || !theirs) return [];
  const out: Range<Decoration>[] = [];
  // Mark what `b` has that `a` doesn't as added, and what `a` has that `b` doesn't as removed.
  const compare = (a: Span, b: Span, markRemoved: boolean) => {
    let i = a.from;
    let j = b.from;
    const parts = diff(
      doc.sliceString(a.from, a.to),
      doc.sliceString(b.from, b.to),
      undefined,
      true,
    );
    for (const [op, text] of parts) {
      if (op === diff.EQUAL) {
        i += text.length;
        j += text.length;
      } else if (op === diff.INSERT) {
        if (text.trim()) out.push(added.range(j, j + text.length));
        j += text.length;
      } else {
        if (markRemoved && text.trim()) out.push(removed.range(i, i + text.length));
        i += text.length;
      }
    }
  };
  if (base) {
    compare(base, mine, true);
    compare(base, theirs, true);
  } else {
    compare(theirs, mine, false);
    compare(mine, theirs, false);
  }
  return out;
}

class MarkdownView {
  decorations: DecorationSet = Decoration.none;
  placeholders: DecorationSet = Decoration.none;
  conflicts: Conflicts;

  constructor(view: EditorView) {
    this.conflicts = scanConflicts(view.state.doc);
    this.build(view);
  }

  update(update: ViewUpdate): void {
    if (update.docChanged) this.conflicts = scanConflicts(update.state.doc);
    if (update.docChanged || update.viewportChanged) this.build(update.view);
  }

  build(view: EditorView): void {
    const doc = view.state.doc;
    const out: Range<Decoration>[] = [];
    const chips: Range<Decoration>[] = [];
    let done = 0; // last line number already decorated
    for (const { from, to } of view.visibleRanges) {
      let n = doc.lineAt(from).number;
      // Back up to the start of the paragraph this line belongs to.
      while (n > 1 && n - 1 > done && continues(doc.line(n - 1).text)) n--;
      n = Math.max(n, done + 1);
      const lastVisible = doc.lineAt(to).number;
      while (n <= lastVisible) {
        let end = n;
        while (end < doc.lines && continues(doc.line(end).text)) end++;
        decorateParagraph(doc, n, end, out, chips);
        done = end;
        n = end + 1;
      }
    }
    for (const [n, cls] of this.conflicts.lines) {
      if (n <= doc.lines) out.push(lineDeco(cls).range(doc.line(n).from));
    }
    out.push(...this.conflicts.marks);
    this.decorations = Decoration.set(out, true);
    this.placeholders = Decoration.set(chips, true);
  }
}

const markdownPlugin = ViewPlugin.fromClass(MarkdownView, {
  decorations: (v) => v.decorations,
  provide: (plugin) =>
    EditorView.atomicRanges.of((view) => view.plugin(plugin)?.placeholders ?? Decoration.none),
});

// Placeholders (and the line structure around block ones) on whole lines covering [from, to].
function placeholdersIn(doc: Text, from: number, to: number): { list: string[]; ok: boolean } {
  const list: string[] = [];
  let ok = true;
  const first = doc.lineAt(from).number;
  const last = doc.lineAt(to).number;
  for (let n = first; n <= last; n++) {
    const text = doc.line(n).text;
    for (const m of text.matchAll(PLACEHOLDER_RE)) {
      list.push(m[0]);
      // A block placeholder must stay alone on its line.
      if (m[1] === "⟪" && m[0] !== text) ok = false;
    }
  }
  return { list, ok };
}

// Reject edits that change the placeholder sequence or glue a block placeholder into a
// paragraph. Checking the result (not the change geometry) lets e.g. `dd` on the line above a
// block placeholder through. Outside the changed span the docs are identical, so comparing the
// line-expanded spans is equivalent to comparing whole docs.
// Programmatic replacements (sync, merges) dispatch with `filter: false` and bypass this.
function placeholderGuard(onBlocked: () => void): Extension {
  return EditorState.changeFilter.of((tr) => {
    if (!tr.docChanged || tr.isUserEvent("undo") || tr.isUserEvent("redo")) return true;
    let fromA = Number.POSITIVE_INFINITY;
    let toA = -1;
    let fromB = Number.POSITIVE_INFINITY;
    let toB = -1;
    tr.changes.iterChangedRanges((fa, ta, fb, tb) => {
      fromA = Math.min(fromA, fa);
      toA = Math.max(toA, ta);
      fromB = Math.min(fromB, fb);
      toB = Math.max(toB, tb);
    });
    const before = placeholdersIn(tr.startState.doc, fromA, toA);
    const after = placeholdersIn(tr.newDoc, fromB, toB);
    const same =
      (after.ok || !before.ok) &&
      before.list.length === after.list.length &&
      before.list.every((p, i) => p === after.list[i]);
    if (!same) setTimeout(onBlocked, 0);
    return same;
  });
}

export function markdownExtensions(onBlockedEdit: () => void): Extension {
  return [markdownPlugin, placeholderGuard(onBlockedEdit)];
}
