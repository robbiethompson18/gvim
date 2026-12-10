// The file dialect end to end: line dialect → formatted file → edited file → line dialect.
// Lives under server/ because the round trip goes through Prettier.

import assert from "node:assert/strict";
import { test } from "node:test";
import { applyFile, editedFrom, hasFileConflict } from "../core/filemd.ts";
import { merge3 } from "../core/merge.ts";
import { conflictFile, fileView, formatMarkdown } from "./format.ts";

const DOC = [
  "% The Title",
  "# Heading *one*",
  "",
  "First paragraph with **bold**, *italic*, a [link](https://example.com/a_b) and snake_case. It runs long enough that the formatter has to wrap it onto a second line, which is the point.",
  "",
  "Second paragraph\\",
  "with a soft break and a footnote⟦footnote 1: Epoch has the numbers · fn:kix.f1⟧.",
  "// claude: a note",
  "// ┆ on two lines",
  "",
  "- bullet one",
  "  - nested",
  "- [ ] todo",
  "1. first",
  "2. second",
  "",
  "⟪table 3×4 · t-9f2c⟫",
  "Literal \\*stars\\*, `code_span\\*`, 2 < 3, a <b> tag and ⟦image · kix.img⟧.",
  "",
].join("\n");

// Edit the formatted file and return the resulting line-dialect markdown.
async function edit(line: string, change: (file: string) => string) {
  const view = await fileView(line);
  const edited = change(view.file);
  assert.notEqual(edited, view.file, "the edit didn't match anything");
  return applyFile(view.lens, edited);
}

test("the formatted file reads like a blog post", async () => {
  const { file } = await fileView(DOC, {
    gdoc: "https://docs.google.com/document/d/x",
    title: "T",
  });
  assert.equal(
    file,
    `---
title: T
gdoc: https://docs.google.com/document/d/x
---

% The Title

# Heading _one_

First paragraph with **bold**, _italic_, a [link](https://example.com/a_b) and snake_case. It runs
long enough that the formatter has to wrap it onto a second line, which is the point.

Second paragraph\\
with a soft break and a footnote[^1].

[^1]: Epoch has the numbers

<!-- claude: a note
on two lines -->

- bullet one
  - nested
- [ ] todo

1. first
2. second

⟪table 3×4 · t-9f2c⟫

Literal \\*stars\\*, \`code_span*\`, 2 < 3, a \\<b> tag and ⟦image · kix.img⟧.
`,
  );
});

test("an untouched or merely reformatted file changes nothing", async () => {
  const view = await fileView(DOC);
  assert.deepEqual(applyFile(view.lens, view.file), { line: DOC, changed: false });
  // Re-wrapped by hand and with * for italics, as an unformatted save would have it.
  const rewrapped = view.file
    .replace("snake_case. It runs\nlong", "snake_case. It\nruns long")
    .replace("_italic_", "*italic*");
  assert.notEqual(rewrapped, view.file);
  assert.deepEqual(applyFile(view.lens, rewrapped), { line: DOC, changed: false });
  assert.deepEqual(applyFile(view.lens, await formatMarkdown(rewrapped)), {
    line: DOC,
    changed: false,
  });
});

test("an edit changes only its paragraph and keeps the blank ones", async () => {
  const { line } = await edit(DOC, (f) => f.replace("First paragraph", "Opening paragraph"));
  assert.equal(line, DOC.replace("First paragraph", "Opening paragraph"));
});

test("a new paragraph gets the blank line its neighbours have", async () => {
  const { line } = await edit(DOC, (f) =>
    f.replace("\n\nSecond paragraph", "\n\nA new one.\n\nSecond paragraph"),
  );
  assert.equal(line, DOC.replace("\n\nSecond paragraph", "\n\nA new one.\n\nSecond paragraph"));
});

test("a deleted paragraph takes one blank line with it", async () => {
  const { line } = await edit(DOC, (f) => f.replace(/First paragraph[\s\S]*?the point\.\n\n/, ""));
  assert.equal(line, DOC.replace(/First paragraph.*\n\n/, ""));
});

test("list edits keep nesting and add items without blank lines", async () => {
  const { line } = await edit(DOC, (f) =>
    f.replace("  - nested\n", "  - nested deeper\n  - and a sibling\n"),
  );
  assert.equal(line, DOC.replace("  - nested\n", "  - nested deeper\n  - and a sibling\n"));
});

test("a new bullet before a reworded paragraph stays a bullet", async () => {
  const doc = "- one\n- two\n\nLast paragraph.\n\nThe end.";
  const { line } = await edit(doc, (f) =>
    f.replace("- two\n\nLast paragraph.", "- two\n- three\n\nLast paragraph, reworded."),
  );
  assert.equal(line, "- one\n- two\n- three\n\nLast paragraph, reworded.\n\nThe end.");
});

test("comments are notes: multi-line, new, and inside lists", async () => {
  const { line } = await edit(DOC, (f) =>
    f
      .replace("on two lines -->", "on two lines\nnow three -->")
      .replace("- [ ] todo\n", "- [ ] todo\n  <!-- @c is this right? -->\n"),
  );
  assert.equal(
    line,
    DOC.replace("// ┆ on two lines", "// ┆ on two lines\n// ┆ now three").replace(
      "- [ ] todo\n",
      "- [ ] todo\n// @c is this right?\n",
    ),
  );
});

test("a new footnote becomes ^[...] and existing ones stay atoms", async () => {
  const { line } = await edit(DOC, (f) =>
    f
      .replace("a footnote[^1].", "a footnote[^1] and another[^why].")
      .replace("[^1]: Epoch", "[^why]: Because [reasons].\n\n[^1]: Epoch"),
  );
  assert.equal(
    line,
    DOC.replace("fn:kix.f1⟧.", "fn:kix.f1⟧ and another^[Because \\[reasons\\].]."),
  );
});

test("an edited paragraph keeps its placeholders and escapes", async () => {
  const { line } = await edit(DOC, (f) => f.replace("Literal ", "Still literal "));
  assert.equal(line, DOC.replace("Literal ", "Still literal "));
});

test("markdown with no Docs form arrives as literal text", async () => {
  const { line } = await edit("Before.\nAfter.", (f) =>
    f.replace("After.", "> quoted\n\n```py\nx = 1\n```\n\nAfter."),
  );
  assert.equal(line, "Before.\n> quoted\n```py\nx = 1\n```\nAfter.");
});

test("text that looks like markdown survives the round trip", async () => {
  const tricky = [
    "\\# not a heading",
    "\\- not a bullet",
    "1\\. not a list",
    "[Note]: not a definition, and [text\\](not-a-link)",
    "trailing_ and _leading underscores, 2 \\* 3 \\* 4, AT&amp;T, <!-- inline -->",
    "\\// not a note",
    "**Bold: **then plain, and ***both***.",
  ].join("\n");
  const view = await fileView(tricky);
  assert.equal(view.lens.lossy, 1, "only the bold trailing space is lossy");
  const { line } = applyFile(view.lens, view.file.replace("not a heading", "still not a heading"));
  assert.equal(line, tricky.replace("not a heading", "still not a heading"));
});

test("empty list items survive, and trailing spaces don't split the alignment", async () => {
  // "- Goals" then an empty nested item: a bare "-" there would underline Goals into a heading.
  const doc = "- Goals \n  - \n- [ ] \n- next \nAfter. ";
  const view = await fileView(doc);
  assert.equal(view.file, "- Goals\n  - <!-- -->\n- [ ]\n- next\n\nAfter.\n");
  assert.equal(view.lens.units.length, 5);
  assert.deepEqual(applyFile(view.lens, view.file), { line: doc, changed: false });
  const { line } = applyFile(view.lens, view.file.replace("- next", "- next thing"));
  // The reworded item keeps the trailing space the file can't show.
  assert.equal(line, "- Goals \n  - \n- [ ] \n- next thing \nAfter. ");
});

test("a conflict becomes markers Prettier leaves alone", async () => {
  const base = "Intro.\n\nThe cat sat.\n\nOutro.";
  const merged = merge3(base, base.replace("sat", "slept"), base.replace("cat sat", "dog ran"));
  assert.equal(merged.clean, false);
  const file = await conflictFile(merged.text);
  assert.equal(
    file,
    `Intro.

<!-- prettier-ignore-start -->
<<<<<<< mine
The cat slept.
=======
The dog ran.
>>>>>>> theirs
<!-- prettier-ignore-end -->

Outro.
`,
  );
  assert.equal(await formatMarkdown(file), file);
  assert.equal(hasFileConflict(file), true);
  // Resolved by keeping his side, with the ignore comments left behind.
  const resolved = file.replace(/<<<<<<< mine\n|=======\nThe dog ran.\n>>>>>>> theirs\n/g, "");
  assert.equal(hasFileConflict(resolved), false);
  const theirs = await fileView(base.replace("cat sat", "dog ran"));
  assert.equal(applyFile(theirs.lens, resolved).line, base.replace("sat", "slept"));
});

test("a save from a stale buffer is read against the version it came from", async () => {
  const v0 = "One.\n\nTwo has a tpyo.\n\nThree.";
  const v1 = v0.replace("tpyo", "typo"); // a remote fix the mirror wrote while he was typing
  const history = [
    { line: v0, ...(await fileView(v0)) },
    { line: v1, ...(await fileView(v1)) },
  ];
  const [old, current] = history as [(typeof history)[0], (typeof history)[0]];
  // His buffer never reloaded: it still has the typo, plus his own edit elsewhere.
  const stale = old.file.replace("Three.", "Three, edited.");
  const found = editedFrom(history, stale, new Set());
  assert.equal(found.index, 0);
  assert.deepEqual(found.missing, ["Two has a typo."]);
  const mine = applyFile(old.lens, stale).line;
  assert.equal(merge3(v0, mine, v1).text, v1.replace("Three.", "Three, edited."));
  // A buffer that did reload shows the fix, so it is read against the current version.
  const reloaded = current.file.replace("Three.", "Three, edited.");
  assert.equal(editedFrom(history, reloaded, new Set()).index, 1);
  // His stale edit is in the very paragraph they fixed: still stale, so the two get merged.
  const sameParagraph = old.file.replace("Two has", "Two really has");
  assert.equal(editedFrom(history, sameParagraph, new Set()).index, 0);
  assert.equal(
    merge3(v0, applyFile(old.lens, sameParagraph).line, v1).text,
    v1.replace("Two has", "Two really has"),
  );
  // Putting the typo back a second time is deliberate.
  assert.equal(editedFrom(history, stale, new Set(found.missing)).index, 1);
});

test("a stale buffer with renumbered footnotes still finds them", async () => {
  const fn = (n: number, id: string) => `⟦footnote ${n}: Same text. · fn:${id}⟧`;
  // What his editor saved: a new footnote ahead of two existing ones with identical text.
  const v0 = `New^[Fresh.]\n\nOld${fn(1, "a")} and${fn(2, "b")}.\n\nEnd.`;
  // What Docs made of it: the new footnote is number 1, the others moved up.
  const v1 = `New⟦footnote 1: Fresh. · fn:c⟧\n\nOld${fn(2, "a")} and${fn(3, "b")}.\n\nEnd.`;
  const history = [
    { line: v0, ...(await fileView(v0)) },
    { line: v1, ...(await fileView(v1)) },
  ];
  // He had reloaded (the file has the new numbers) and edits the last paragraph.
  const edited = (history[1]?.file ?? "").replace("End.", "The end.");
  const found = editedFrom(history, edited, new Set());
  assert.equal(merge3(v0, found.applied.line, v1).text, v1.replace("End.", "The end."));
});
