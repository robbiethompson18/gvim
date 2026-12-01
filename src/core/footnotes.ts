// New footnotes: `^[note text]` (pandoc's inline-note syntax) anywhere in a paragraph creates a
// Docs footnote there on save. Existing footnotes stay immutable placeholders.
//
// The planner only knows text and immutable atoms, so the server saves each new note as a
// SENTINEL character first, then swaps every sentinel for a real footnote in a second
// batchUpdate (createFootnote) and fills the footnotes in a third, once their ids are known.

export const SENTINEL = "\u2042"; // ⁂. Docs silently drops private-use chars like U+E000.

// `^[`, then escaped chars, one level of nested `[…]`, or anything but `]` / newline, then `]`.
// Not after a backslash.
export const NEW_FOOTNOTE_RE = /(?<!\\)\^\[((?:\\.|\[[^\]\n]*\]|[^\]\\\n])*)\]/g;

export function extractNewFootnotes(markdown: string): { markdown: string; notes: string[] } {
  const notes: string[] = [];
  const out = markdown.replace(NEW_FOOTNOTE_RE, (_m, body: string) => {
    notes.push(body.replace(/\\(.)/g, "$1").trim());
    return SENTINEL;
  });
  return { markdown: out, notes };
}
