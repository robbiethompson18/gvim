// Local notes: a buffer line starting with "// " is a note that never reaches Docs. It's a
// private channel between Robbie and Claude (the /watch-gdoc watcher reads and writes them).
// The server strips notes before planning a save, stores them per tab, and splices them back
// into every markdown it hands out, so the browser and scripts/gdoc.ts both see them.
//
// A note is pinned to the paragraph above it (by text). When that line has been edited,
// the note goes after the most similar line; when there's nothing similar, back to its old
// position. Notes can drift after heavy edits, but they're never dropped.

export type Note = {
  text: string; // the whole line, "// ..."
  after: string | null; // text of the paragraph it followed; null = top of the tab
  index: number; // how many doc lines preceded it
};

const NOTE_RE = /^\/\/( |$)/;

export function isNoteLine(line: string): boolean {
  return NOTE_RE.test(line);
}

// A line ending in an odd number of "\" continues onto the next line (one Docs paragraph).
export function continues(line: string): boolean {
  let slashes = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

export function splitNotes(markdown: string): { docMarkdown: string; notes: Note[] } {
  const docLines: string[] = [];
  const notes: Note[] = [];
  for (const line of markdown.split("\n")) {
    if (isNoteLine(line) && !continues(docLines[docLines.length - 1] ?? "")) {
      const paras = paragraphs(docLines);
      notes.push({
        text: line,
        after: paras[paras.length - 1]?.text ?? null,
        index: docLines.length,
      });
    } else {
      docLines.push(line);
    }
  }
  return { docMarkdown: docLines.join("\n"), notes };
}

// Docs paragraphs as (text of all their buffer lines, index of their last line).
function paragraphs(lines: string[]): { text: string; end: number }[] {
  const out: { text: string; end: number }[] = [];
  let start = 0;
  lines.forEach((line, i) => {
    if (continues(line) && i < lines.length - 1) return;
    out.push({ text: lines.slice(start, i + 1).join("\n"), end: i });
    start = i + 1;
  });
  return out;
}

// Share of the shorter line's words that appear in the other: cheap, order-blind similarity.
function similarity(a: string, b: string): number {
  const wa = a.toLowerCase().split(/\s+/).filter(Boolean);
  const wb = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  if (wa.length === 0 || wb.size === 0) return 0;
  const shared = wa.filter((w) => wb.has(w)).length;
  return shared / Math.min(wa.length, wb.size);
}

// Doc line index the note goes after (-1 = top of the tab): the end of the paragraph that best
// matches its anchor. Exact matches beat similar ones; ties go to the one nearest its old spot.
function placeAfter(lines: string[], note: Note): number {
  if (note.after === null) return -1;
  const old = note.index - 1;
  let best = -1;
  let bestScore = 0;
  for (const para of paragraphs(lines)) {
    const score = para.text === note.after ? 2 : similarity(para.text, note.after);
    const closer = Math.abs(para.end - old) < Math.abs(best - old);
    if (score > bestScore || (score === bestScore && score > 0 && closer)) {
      best = para.end;
      bestScore = score;
    }
  }
  if (bestScore >= 0.5) return best;
  // Nothing similar is left: back to its old position, without splitting a paragraph.
  let at = Math.min(note.index, lines.length) - 1;
  while (at >= 0 && at < lines.length - 1 && continues(lines[at] ?? "")) at++;
  return at;
}

export function injectNotes(docMarkdown: string, notes: Note[]): string {
  if (notes.length === 0) return docMarkdown;
  const lines = docMarkdown.split("\n");
  const byLine = new Map<number, string[]>();
  for (const note of notes) {
    const at = placeAfter(lines, note);
    byLine.set(at, [...(byLine.get(at) ?? []), note.text]);
  }
  const out: string[] = [...(byLine.get(-1) ?? [])];
  lines.forEach((line, i) => {
    out.push(line, ...(byLine.get(i) ?? []));
  });
  return out.join("\n");
}
