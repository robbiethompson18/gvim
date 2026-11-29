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

## Not represented

Comments, suggestions (shown as placeholders), fonts, colors, sizes, underline, strikethrough,
alignment, indentation of non-list paragraphs, headers/footers, footnote bodies. Untouched
paragraphs keep all of these; an edited paragraph keeps them too except bold/italic/link, which
are re-applied from the markdown.
