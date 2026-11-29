// Cosmetic markdown styling for the gvim dialect (docs/markdown-format.md), plus placeholder
// protection. Markers stay real, visible text (dimmed) so vim motions move over them.
import { EditorState, type Extension, type Range, type Text } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { MARKER_BASE, MARKER_MINE, MARKER_SPLIT, MARKER_THEIRS } from "../core/merge.ts";
import { PLACEHOLDER_RE } from "../core/placeholders.ts";

const dim = Decoration.mark({ class: "md-dim" });

class CheckboxWidget extends WidgetType {
  toDOM(): HTMLElement {
    const box = document.createElement("span");
    box.className = "md-checkbox";
    box.setAttribute("aria-label", "checklist item");
    return box;
  }
  eq(): boolean {
    return true;
  }
}
const checkbox = Decoration.replace({ widget: new CheckboxWidget() });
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

  const prefix = BLOCK_PREFIX_RE.exec(text)?.[0] ?? "";
  const list = LIST_RE.exec(text);
  if (list) {
    const markerStart = list[0].length - (list[1]?.length ?? 0);
    if (list[1] === "- [ ] ") {
      // Draw the checklist marker as a box, like Docs. It's atomic, so vim motions hop over
      // it, but it's still real text: `0d2w` or `S` removes it like any other marker.
      const box = checkbox.range(from + markerStart, from + list[0].length);
      out.push(box);
      chips.push(box);
    } else {
      out.push(dim.range(from + markerStart, from + list[0].length));
    }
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
        segStart = i + run;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  flush(text.length);
}

// Line number -> class for conflict hunks: marker lines plus the lines of each section.
function scanConflicts(doc: Text): Map<number, string> {
  const classes = new Map<number, string>();
  let section: string | null = null;
  let n = 0;
  for (const line of doc.iterLines()) {
    n++;
    if (line === MARKER_MINE) {
      section = "md-conf-mine";
      classes.set(n, "md-conf-marker md-conf-mine");
    } else if (line === MARKER_BASE && section) {
      section = "md-conf-base";
      classes.set(n, "md-conf-marker md-conf-base");
    } else if (line === MARKER_SPLIT && section) {
      section = "md-conf-theirs";
      classes.set(n, "md-conf-marker md-conf-theirs");
    } else if (line === MARKER_THEIRS && section) {
      classes.set(n, "md-conf-marker md-conf-theirs");
      section = null;
    } else if (section) {
      classes.set(n, section);
    }
  }
  return classes;
}

class MarkdownView {
  decorations: DecorationSet = Decoration.none;
  placeholders: DecorationSet = Decoration.none;
  conflicts: Map<number, string>;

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
    for (const [n, cls] of this.conflicts) {
      if (n <= doc.lines) out.push(lineDeco(cls).range(doc.line(n).from));
    }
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
