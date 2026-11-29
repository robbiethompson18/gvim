// End-to-end check against a real scratch doc: open it through the running server, apply a
// sequence of markdown edits via /api/save, and after each one confirm that the doc,
// re-fetched and re-serialized, equals the buffer we sent. Also exercises a stale save.
//
//   node scripts/e2e.ts <google-docs-url-of-a-scratch-doc>
//
// It overwrites the doc's first tab. Never point it at a doc you care about.

import type { OpenResponse, SaveResponse } from "../src/core/api.ts";

const BASE = "http://127.0.0.1:7108";
const url = process.argv[2];
if (!url) throw new Error("usage: node scripts/e2e.ts <scratch doc url>");

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  if (!res.ok) throw new Error(`${path} ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

const opened = await post<OpenResponse>("/api/open", { url });
let rev = opened.revisionId;
let current = opened.markdown;
console.log(
  `opened "${opened.docTitle}" / ${opened.tabTitle}, ${current.split("\n").length} lines`,
);

async function step(name: string, edit: (md: string) => string): Promise<boolean> {
  const next = edit(current);
  const res = await post<SaveResponse>("/api/save", {
    sessionId: opened.sessionId,
    baseRevisionId: rev,
    markdown: next,
  });
  if (res.status !== "saved" && res.status !== "noop") {
    console.log(`✗ ${name}: ${JSON.stringify(res)}`);
    return false;
  }
  rev = res.revisionId;
  const fetched = await post<{ markdown: string; revisionId: string }>("/api/fetch", {
    sessionId: opened.sessionId,
  });
  const ok = fetched.markdown === next && !("canonicalMarkdown" in res && res.canonicalMarkdown);
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) {
    console.log(`--- sent\n${next}\n--- doc now\n${fetched.markdown}\n---`);
  }
  current = fetched.markdown;
  rev = fetched.revisionId;
  return ok;
}

const STEPS: [string, (md: string) => string][] = [
  [
    "replace everything",
    () =>
      [
        "% gvim e2e",
        "# Heading one",
        "Plain paragraph with **bold**, *italic*, ***both*** and a [link](https://example.com/a_(b\\)).",
        "- first bullet",
        "- second bullet",
        "  - nested bullet",
        "1. one",
        "2. two",
        "- [ ] a checkbox",
        "## Heading two",
        "line one\\",
        "line two after a soft break",
        "",
        "Last paragraph.",
      ].join("\n"),
  ],
  ["typo fix mid paragraph", (md) => md.replace("Plain paragraph", "Plainer paragraph")],
  [
    "add bullet after second",
    (md) => md.replace("- second bullet\n", "- second bullet\n- third bullet\n"),
  ],
  ["append numbered item", (md) => md.replace("2. two\n", "2. two\n3. three\n")],
  ["change heading level", (md) => md.replace("## Heading two", "### Heading two")],
  ["bold a word", (md) => md.replace("Last paragraph.", "Last **paragraph**.")],
  ["remove a link", (md) => md.replace("[link](https://example.com/a_(b\\))", "link")],
  ["unbold and unitalic", (md) => md.replace("**bold**, *italic*", "bold, italic")],
  ["unbullet a line", (md) => md.replace("- third bullet", "third bullet")],
  ["delete a paragraph", (md) => md.replace("third bullet\n", "")],
  [
    "join two lines (vim J)",
    (md) => md.replace("- first bullet\n- second bullet", "- first bullet second bullet"),
  ],
  [
    "split a line",
    (md) => md.replace("first bullet second bullet", "first bullet\n- second bullet"),
  ],
  ["indent nested deeper", (md) => md.replace("  - nested bullet", "    - nested bullet")],
  ["new paragraph at top", (md) => `Top line\n${md}`],
  ["heading to normal", (md) => md.replace("# Heading one", "Heading one")],
  ["emoji and unicode", (md) => md.replace("Top line", "Top line 🎉 naïve — ok")],
  ["delete the last paragraph's text", (md) => md.replace("Last **paragraph**.", "")],
  ["escaped specials", (md) => md.replace("Top line", "Top \\*literal\\* [x] line")],
];

let failures = 0;
for (const [name, edit] of STEPS) if (!(await step(name, edit))) failures++;

// Stale save: base on an old revision after the doc moved on.
const oldRev = opened.revisionId;
const stale = await post<SaveResponse>("/api/save", {
  sessionId: opened.sessionId,
  baseRevisionId: oldRev,
  markdown: `${current}\nstale edit`,
});
console.log(`${stale.status === "stale" ? "✓" : "✗"} stale save detected (${stale.status})`);
if (stale.status !== "stale") failures++;

console.log(failures === 0 ? "ALL OK" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
