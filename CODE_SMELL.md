# Code smells

Debt left on purpose, newest first.

## 2026-12-02: file mirror (`src/core/filemd.ts`, `src/server/mirror.ts`)

- **Stale-buffer detection is a guess.** The mirror can't see whether VS Code reloaded the file, so
  `editedFrom` infers it from what a save contains. A deliberate revert of every remote change since
  the last save is read as a stale buffer once and put back. A small VS Code extension that applies
  remote edits to the live buffer (as `src/web/sync.ts` does in the browser) would remove the guess.
- **`mirror.ts` has no unit tests.** Its sync loop is only covered by `scripts/e2e-mirror.ts`, which
  needs the server, a signed-in account and a scratch doc.
- **Emphasis next to punctuation.** `renderInlines` moves edge whitespace out of bold/italic runs,
  but a styled run that starts or ends with punctuation and touches a letter (`a**"b"**c`) still
  isn't valid CommonMark emphasis. The file then shows literal asterisks, and editing that paragraph
  would send them to the doc.
- **Pasted code blocks in a doc that uses blank spacer paragraphs.** Each line of a fenced block
  becomes a paragraph, and each gets a blank paragraph after it, like any new paragraph.
- **Conflict sides are rendered on their own**, so a nested list item at the start of a side loses
  its nesting in the file. Resolving and saving then un-nests it in the doc.
- **Editing an existing footnote's definition in the file does nothing**, silently.
- **`scripts/e2e-mirror.ts` leaves a footnote in the scratch doc on every run**, because gvim can't
  delete placeholders.
