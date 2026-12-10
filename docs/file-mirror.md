# File mirrors and the file dialect

A file mirror is a Docs tab as a local markdown file, kept in sync both ways by the gvim server, so
Robbie can write in VS Code with Prettier on save. Opening a doc in gvim (`@gvim <link>`) starts the
mirror and shows its path in the top bar; the link opens it in VS Code.
`node scripts/gdoc.ts mirror <docs url>` does the same from a shell.

- Files: `~/gdocs/<doc-title>.md`, or `<doc-title>.<tab-title>.md` when the doc has several tabs
  (`GVIM_MIRROR_DIR` overrides the folder).
- Code: `src/core/filemd.ts` (the dialect and the edit translation), `src/server/format.ts`
  (Prettier), `src/server/mirror.ts` (the sync loop).
- State: `~/.local/state/gvim/mirrors.json` (which file mirrors which tab) and
  `~/.local/state/gvim/<docId>/<tabId>.mirror.json` (the revision the file is based on). Mirror
  events are in `sync.jsonl` as `mirror-*`.
- `GET /api/mirrors` lists the mirrors and their state (`ok`, `conflict`, `error`).
- Deleting the file stops its mirror. So does deleting the tab: the mirror notifies once, stops
  and leaves the file, which may be the last copy of the tab.

## The file dialect

Blog-post markdown, as in `~/repos/personal-website`:

```text
---
title: Doc title
gdoc: https://docs.google.com/document/d/…/edit?tab=t.0
---

# Heading

A paragraph, hard-wrapped at 100 columns by Prettier, with **bold**, _italic_ and a
[link](https://example.com). A line ending in a backslash\
is a soft line break (Shift+Enter in Docs).

- a bullet
  - a nested one
- [ ] a checklist item

A sentence with a footnote.[^1]

[^1]: The footnote's text.

<!-- claude: a local note. It can run over
several lines. -->
```

- **Paragraphs** are separated by blank lines. A newline inside one is a space.
- **Local notes** are HTML comments in a paragraph of their own (or on their own line under a list
  item). They never reach Docs. They are the same notes the browser editor shows as `// ` lines; a
  multi-line comment is several `// ` lines there, the later ones starting `// ┆ `. An inline
  comment in the middle of a sentence is ordinary text and does go to the doc.
- **Footnotes**: `[^3]` is the doc's footnote 3, and its definition below the paragraph shows the
  text, which can't be edited from the file. A new footnote is a new name plus a definition
  (`[^why]` and `[^why]: Because.`); after the save it comes back numbered.
- **Title and Subtitle** paragraphs start with `% ` and `%% `.
- **Placeholders** (`⟦image · id⟧`, `⟪table · id⟫`) are the same as in the line dialect and just as
  immutable.
- **The front matter** is written by the mirror and ignored when reading.
- **Markdown with no Docs form** (code fences, quotes, tables, raw HTML) is sent as the literal text
  typed, one paragraph per line. Inline code keeps its backticks.

## How an edit gets to the doc

The file dialect is lossy. Prettier collapses blank lines and double spaces, markdown drops a
paragraph's trailing space, and CommonMark can't write a nested bullet with no parent. So an edited
file is never converted back as a whole:

1. `buildLens` parses the file the server wrote for a revision and pairs each item with the
   line-dialect paragraph it came from.
2. `applyFile` diffs the saved file against that. A paragraph that still reads the same keeps its
   exact source. Only paragraphs that differ are taken from the file.
3. The result is line-dialect markdown and goes through the ordinary `/api/save`.

Blank paragraphs (the file doesn't show them) stay where they are around untouched text. A new
paragraph gets as many after it as the paragraph before it has, none between list items.

Formatting-only changes (re-wrapping, `*x*` to `_x_`) change nothing, so cmd-S on its own never
writes to the doc. The mirror also never rewrites the file just to format it.

## Remote changes, stale buffers and conflicts

The mirror asks Docs for the revision every 5s (every 60s after 10 idle minutes, not at all once the
file has gone a week untouched) and writes remote changes into the file.

VS Code reloads a changed file only when its buffer has no unsaved edits. Otherwise the next save
hits "the content of the file is newer", and Overwrite saves the old buffer over the remote changes.
`editedFrom` recognises that: a saved file that shows none of the changes the mirror wrote since his
last save is read against the version it was edited from, and the two are merged. The same file
reverting the same changes a second time is taken as deliberate. Setting
`"files.saveConflictResolution": "overwriteFileOnDisk"` in VS Code skips the dialog.

When both sides changed the same words, the file gets git conflict markers (`<<<<<<< mine`,
`=======`, `>>>>>>> theirs`) inside a `prettier-ignore` range, a macOS notification fires, and
nothing syncs until a save without markers. A save Docs refuses (a deleted placeholder) also
notifies and shows as `error` in `/api/mirrors`.

A problem notifies once, and again only after the mirror has been `ok` or the message changes. A
poll that throws (offline, signed out) shows as `error` but never notifies, because the next poll
retries it and the network drops on every sleep and wake. A save that throws does notify. Until
2026-12-09 every change of message notified, so a mirror whose tab had been deleted notified twice
on each network blip for a week.

Only one program should write a mirror file. An agent works in its own copy (`scripts/gdoc.ts pull`
/ `push`, same dialect) and its pushes arrive in the mirror as remote changes.

## Testing

- `pnpm test`: the dialect, edit translation, conflicts and stale buffers
  (`src/server/filemd.test.ts`).
- `node scripts/e2e-mirror.ts <scratch doc url>`: a real mirror against a real doc. It leaves one
  footnote per run, and `scripts/e2e.ts` can't overwrite a doc that has footnotes, so give the two
  scripts different scratch docs.
