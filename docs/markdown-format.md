# The gvim markdown dialect

gvim shows a Google Docs tab as a line-oriented markdown dialect. It is not CommonMark: it is
designed so every Docs paragraph is exactly one buffer line and the round trip doc → markdown →
doc is lossless for the features below.

## Blocks (one buffer line = one Docs paragraph)

Prefixes, in this order, at the start of a line:

1. List indent: two spaces per nesting level (only before a list marker).
2. List marker: `- ` (bullet), `- [ ] ` (checklist), or `<digits>. ` (numbered; the number is
   cosmetic, Docs does the numbering).
3. Paragraph style: `# `…`###### ` = Heading 1–6, `% ` = Title, `%% ` = Subtitle. Nothing =
   Normal text.

Examples: `## Goals`, `- buy milk`, `  1. nested numbered`, `- ## heading-styled bullet`.

A line ending in an unescaped `\` continues the same paragraph on the next buffer line (a Docs
soft line break, Shift+Enter).

An empty line is an empty paragraph (Docs has no "blank line separates paragraphs" rule).

## Inline

- `**` toggles bold, `*` toggles italic, `***` toggles both. A run of 4+ stars is literal.
  Toggles, not pairs: unclosed styling just ends at the end of the paragraph.
- `[text](target)` is a link. Target is a URL, or `#heading=<id>`, `#bookmark=<id>`,
  `#tab=<id>` (optionally `@<tabId>` after a heading/bookmark id) for links inside the doc.
  Inside the target, `\)` and `\\` are escapes.
- `\` before any ASCII punctuation (or `⟦ ⟧ ⟪ ⟫`) makes it literal. The serializer escapes
  `\ * [ ]` everywhere and a leading `# % - 1.` that would otherwise read as a block prefix.
- Underscores are not special (prose has snake_case).

## Placeholders (immutable in v1)

- `⟦label · id⟧` inline: image, person chip, rich link, footnote ref, equation, page break,
  horizontal rule, auto text, a pending suggestion.
- `⟪label · id⟫` on its own line: table, table of contents, section break.

The editor treats them as atomic and refuses edits that touch them. The server rejects a save
whose placeholder ids (in order) differ from the doc's.

A footnote placeholder's label carries the footnote's text (`⟦footnote 1: Epoch has… · fn:…⟧`),
since that's the only place it's visible.

## New footnotes

`^[note text]` (pandoc's inline note) creates a Docs footnote at that spot on save; the buffer
then shows it as a footnote placeholder. The note is plain text (`\` escapes still apply; one
level of nested `[…]` is allowed). Literal `^[` in doc text serializes as `^\[`. The server saves
each note as a `⁂` first, then swaps it for `createFootnote` and fills the footnote in two more
batchUpdates (`src/core/footnotes.ts`). Existing footnotes stay immutable.

## Local notes (never synced)

A line starting with `// ` is a gvim-only note (shown on a yellow background). The server strips
notes before planning a save and keeps them in `~/.local/state/gvim/<docId>/<tabId>.notes.json`,
pinned to the text of the paragraph above. Every markdown it hands out (open, fetch, canonical)
has them spliced back in, so the browser and `scripts/gdoc.ts` see them; a note follows its
paragraph through edits by best text match, and falls back to its old position
(`src/core/notes.ts`). Revision ids carry a notes version (`<docs revision>~n<version>`), so a
notes-only change propagates and merges like a text edit. A real paragraph starting with `//`
serializes as `\//`.

In a file mirror (`docs/file-mirror.md`) the same notes are `<!-- -->` comments, which can span
lines. Such a note is several note lines here, the later ones marked `// ┆ `.

## Not represented

Comments, suggestions (shown as placeholders), fonts, colors, sizes, underline, strikethrough,
alignment, indentation of non-list paragraphs, headers/footers, formatting inside footnotes. Untouched
paragraphs keep all of these; an edited paragraph keeps them too except bold/italic/link, which
are re-applied from the markdown.

## Editor typography and warnings (not part of the dialect)

- Typing `'` `"` in insert mode inserts curly quotes, and `--` becomes `—`, as Docs' autocorrect
  does, so text typed in gvim matches text collaborators type in Docs. Not after a `\`, inside a
  placeholder, a link target or a URL (`src/core/typography.ts`). `\'` gives a straight quote.
- `:Fix` applies the same conversion to the whole buffer as one undo step.
- Red wavy underline (reason on hover) on markdown that would look wrong in Docs: an unclosed
  `**`/`*` (styles the rest of the paragraph), `_x_` and backticks (shown literally). Warnings
  only; saves still go through (`lintParagraph` in `src/web/decorations.ts`).
