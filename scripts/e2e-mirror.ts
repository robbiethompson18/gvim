// End-to-end check of the file mirror against a real scratch doc: start a mirror through the
// running server, then play Robbie (writing the file, sometimes from a stale buffer) and a
// collaborator (saving through /api/save) and check that the doc and the file converge.
//
//   node scripts/e2e-mirror.ts <google-docs-url-of-a-scratch-doc>
//
// It overwrites the doc's first tab and its local notes. Never point it at a doc you care about.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { MirrorInfo, OpenResponse, SaveResponse } from "../src/core/api.ts";

const BASE = "http://127.0.0.1:7108";
const url = process.argv[2];
if (!url) throw new Error("usage: node scripts/e2e-mirror.ts <scratch doc url>");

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const open = () => post<OpenResponse>("/api/open", { url });
const docLine = async () => (await open()).markdown;

// Save as another client would: against the doc's current revision.
async function remoteSave(edit: (line: string) => string): Promise<void> {
  const opened = await open();
  const res = await post<SaveResponse>("/api/save", {
    sessionId: opened.sessionId,
    baseRevisionId: opened.revisionId,
    markdown: edit(opened.markdown),
  });
  if (res.status !== "saved" && res.status !== "noop")
    throw new Error(`remote save: ${JSON.stringify(res)}`);
}

let failures = 0;
async function check(name: string, test: () => Promise<boolean> | boolean): Promise<void> {
  // The mirror notices a file change within 300ms and polls the doc every 5s.
  for (let waited = 0; waited < 20_000; waited += 500) {
    if (await test()) {
      console.log(`ok    ${name}`);
      return;
    }
    await sleep(500);
  }
  failures++;
  console.log(`FAIL  ${name}`);
}

const TEXT = [
  "% Mirror e2e",
  "# Heading",
  "",
  "First paragraph, with **bold** and a tpyo. ",
  "",
  "Second paragraph.",
  "",
  "- one",
  "  - nested",
  "- two",
  "",
  "Last paragraph.",
];

// Placeholders can't be deleted through gvim, so footnotes from earlier runs stay, at the end.
const leftovers = (await docLine()).match(/⟦[^⟧]*⟧/g) ?? [];
if (leftovers.length > 0) TEXT.push(`Leftovers: ${leftovers.join(" ")}`);
const START = TEXT.join("\n");

await remoteSave(() => START);
const stale = await post<MirrorInfo>("/api/mirror", { url });
if (existsSync(stale.path)) rmSync(stale.path); // drop any mirror left by an earlier run
await check("old mirror stops when its file is deleted", async () => {
  const mirrors = await (await fetch(`${BASE}/api/mirrors`)).json();
  return !(mirrors as MirrorInfo[]).some((m) => m.path === stale.path);
});
await remoteSave(() => START); // also clears local notes
const mirror = await post<MirrorInfo>("/api/mirror", { url });
const file = () => readFileSync(mirror.path, "utf8");
const write = (text: string) => writeFileSync(mirror.path, text);
console.log(`mirror at ${mirror.path}`);

const original = file();
await check("file shows the doc", () =>
  original.includes("First paragraph, with **bold** and a tpyo.\n\nSecond paragraph."),
);

write(file().replace("Second paragraph.", "Second paragraph, edited locally."));
await check(
  "a local edit reaches the doc, blank paragraphs intact",
  async () =>
    (await docLine()) === START.replace("Second paragraph.", "Second paragraph, edited locally."),
);

await remoteSave((line) => line.replace("Last paragraph.", "Last paragraph, edited remotely."));
await check("a remote edit reaches the file", () =>
  file().includes("Last paragraph, edited remotely."),
);

// A collaborator fixes the typo while his buffer (the file as it is now) has unsaved edits.
const buffer = file();
await remoteSave((line) => line.replace("tpyo", "typo"));
await check("remote typo fix reaches the file", () => file().includes("a typo."));
write(buffer.replace("- two", "- two\n- three"));
await check("a stale save keeps the remote fix and adds his edit", async () => {
  const line = await docLine();
  return line.includes("a typo. ") && line.includes("- two\n- three\n");
});
await check("and the file is rewritten with both", () =>
  /a typo\.[\s\S]*- two\n- three\n/.test(file()),
);

// Both edit the same words: conflict markers in the file, nothing pushed until resolved.
const before = file();
await remoteSave((line) => line.replace("Heading", "Heading by them"));
await check("remote heading edit reaches the file", () => file().includes("Heading by them"));
write(before.replace("# Heading", "# Heading by me"));
await check("a conflicting stale save puts markers in the file", () =>
  file().includes("<<<<<<< mine\n# Heading by me\n=======\n# Heading by them\n>>>>>>> theirs"),
);
await check("mirror reports the conflict", async () => {
  const mirrors = (await (await fetch(`${BASE}/api/mirrors`)).json()) as MirrorInfo[];
  return mirrors.find((m) => m.path === mirror.path)?.state === "conflict";
});
write(file().replace(/<<<<<<< mine\n|=======\n# Heading by them\n>>>>>>> theirs\n/g, ""));
await check("resolving the markers pushes his side", async () =>
  (await docLine()).includes("# Heading by me\n"),
);
await check("and the file is clean again", () => !file().includes("prettier-ignore"));

// Notes and footnotes. The footnote text is unique per run, so it can't be mistaken for one an
// earlier run left behind.
const because = `Because ${Date.now() % 100_000}.`;
write(
  file()
    .replace(
      "Second paragraph, edited locally.",
      `Second paragraph, edited locally.[^why]\n\n[^why]: ${because}\n\n<!-- claude: a note\non two lines -->`,
    )
    .replace("- one\n", "- one\n  <!-- @c under a bullet -->\n"),
);
await check("comments become local notes, a new footnote a real one", async () => {
  const line = await docLine();
  const footnote = line.indexOf(`edited locally.⟦footnote 1: ${because} · fn:`);
  const note = line.indexOf("⟧\n// claude: a note\n// ┆ on two lines\n", footnote);
  return footnote !== -1 && note !== -1 && line.includes("- one\n// @c under a bullet\n");
});
await check("the file shows the footnote by number", () =>
  file().includes(
    `edited locally.[^1]\n\n[^1]: ${because}\n\n<!-- claude: a note\non two lines -->`,
  ),
);

write(`${file()}\n<!-- this is fine -->\n`);
await check("a note-only edit is saved", async () => (await docLine()).endsWith("// this is fine"));

const settled = file();
await remoteSave((line) => line.replace("Last paragraph, edited remotely.", "Last paragraph."));
await check("still in sync at the end: a remote edit reaches the file", () => file() !== settled);

console.log(failures === 0 ? "\nall passed" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
