// Pull a Docs tab into a local markdown file and push edits back, through the running gvim
// server, so an agent can edit a doc with ordinary file tools while Robbie has it open in gvim.
// His browser tab polls the doc and three-way merges whatever we push into his buffer.
//
//   node scripts/gdoc.ts pull <file> [<docs url>]  # url needed the first time; later pulls reuse it
//   node scripts/gdoc.ts push <file>               # save; merges with remote edits if the doc moved
//   node scripts/gdoc.ts wait <file> [--quiet <s>] [--max <s>] [--timeout <s>]
//       # block until the doc's revision differs from the last pull/push, then until it has been
//       # quiet for --quiet seconds (default 10) or changing for --max seconds (default 60).
//       # Exits 0 on change, 3 on --timeout (default 540, under Bash's 10-minute cap).
//   node scripts/gdoc.ts comment <file> <text> [--quote <text>]
//       # post a comment on the doc. Unanchored (the Drive API can't attach it to text): it shows
//       # in Docs' comments panel; --quote shows as the grey quoted snippet on the card.
//
// State lives beside the file: <file>.gvim.json (session + revision) and <file>.base (the doc's
// markdown at that revision, the merge base for push).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type {
  CommentResponse,
  FetchResponse,
  OpenResponse,
  RevResponse,
  SaveResponse,
} from "../src/core/api.ts";
import { hasConflictMarkers, merge3 } from "../src/core/merge.ts";

const BASE = "http://127.0.0.1:7108";

type State = { sessionId: string; revisionId: string; docUrl: string };

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  if (!res.ok) throw new Error(`${path} ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

const stateFile = (file: string) => `${file}.gvim.json`;
const baseFile = (file: string) => `${file}.base`;

function readState(file: string): State {
  if (!existsSync(stateFile(file))) throw new Error(`no ${stateFile(file)}: pull with a url first`);
  return JSON.parse(readFileSync(stateFile(file), "utf8")) as State;
}

function writeState(file: string, state: State, base: string): void {
  writeFileSync(stateFile(file), `${JSON.stringify(state, null, 2)}\n`);
  writeFileSync(baseFile(file), base);
}

async function pull(file: string, url: string | undefined): Promise<void> {
  if (url || !existsSync(stateFile(file))) {
    if (!url) throw new Error("first pull needs a docs url");
    const opened = await api<OpenResponse>("/api/open", { url });
    writeFileSync(file, opened.markdown);
    writeState(
      file,
      { sessionId: opened.sessionId, revisionId: opened.revisionId, docUrl: opened.docUrl },
      opened.markdown,
    );
    console.log(`pulled "${opened.docTitle}" / ${opened.tabTitle} @ ${opened.revisionId}`);
    return;
  }
  const state = readState(file);
  const latest = await api<FetchResponse>("/api/fetch", { sessionId: state.sessionId });
  writeFileSync(file, latest.markdown);
  writeState(file, { ...state, revisionId: latest.revisionId }, latest.markdown);
  console.log(`pulled @ ${latest.revisionId} (last edit by ${latest.lastModifyingUser ?? "?"})`);
}

async function push(file: string): Promise<void> {
  const state = readState(file);
  let base = readFileSync(baseFile(file), "utf8");
  let mine = readFileSync(file, "utf8");
  let revisionId = state.revisionId;
  if (hasConflictMarkers(mine)) throw new Error(`${file} has conflict markers; resolve them first`);

  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await api<SaveResponse>("/api/save", {
      sessionId: state.sessionId,
      baseRevisionId: revisionId,
      markdown: mine,
    });
    if (res.status === "saved" || res.status === "noop") {
      const final = res.status === "saved" ? (res.canonicalMarkdown ?? mine) : mine;
      writeFileSync(file, final);
      writeState(file, { ...state, revisionId: res.revisionId }, final);
      const note = res.status === "saved" && res.warning ? ` (${res.warning})` : "";
      console.log(`${res.status} @ ${res.revisionId}${note}`);
      return;
    }
    if (res.status === "invalid") throw new Error(`server rejected the edit: ${res.error}`);
    if (res.status === "rate_limited") {
      await new Promise((r) => setTimeout(r, res.retryAfterMs));
      continue;
    }
    // stale: Robbie (or someone) edited since our base. Merge their version into ours.
    const theirs = await api<FetchResponse>("/api/fetch", { sessionId: state.sessionId });
    const merged = merge3(base, mine, theirs.markdown);
    base = theirs.markdown;
    revisionId = theirs.revisionId;
    mine = merged.text;
    if (!merged.clean) {
      writeFileSync(file, mine);
      writeState(file, { ...state, revisionId }, base);
      console.error(`conflict with remote edits; ${file} now has conflict markers. Not pushed.`);
      process.exit(2);
    }
    console.log(`doc moved to ${revisionId}; merged cleanly, retrying`);
  }
  throw new Error("gave up after 5 attempts");
}

async function wait(file: string, quietS: number, maxS: number, timeoutS: number): Promise<void> {
  const state = readState(file);
  const rev = async () =>
    (await api<RevResponse>(`/api/rev?session=${encodeURIComponent(state.sessionId)}`)).revisionId;
  const start = Date.now();
  let firstChange: number | null = null;
  let lastRev = state.revisionId;
  let lastChange = 0;
  while (Date.now() - start < timeoutS * 1000) {
    const now = Date.now();
    const current = await rev();
    if (current !== lastRev) {
      lastRev = current;
      lastChange = now;
      firstChange ??= now;
    }
    if (
      firstChange !== null &&
      (now - lastChange >= quietS * 1000 || now - firstChange >= maxS * 1000)
    ) {
      console.log(`changed: ${state.revisionId} -> ${current}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.log("timeout: no change");
  process.exit(3);
}

function flag(args: string[], name: string, fallback: number): number {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : fallback;
}

async function comment(file: string, content: string, quote: string | undefined): Promise<void> {
  const { sessionId } = readState(file);
  const res = await api<CommentResponse>("/api/comment", { sessionId, content, quote });
  console.log(`commented ${res.commentId}`);
}

const [cmd, file, ...rest] = process.argv.slice(2);
if (!cmd || !file) throw new Error("usage: gdoc.ts pull|push|wait|comment <file> ...");
if (cmd === "pull") await pull(file, rest[0]);
else if (cmd === "push") await push(file);
else if (cmd === "wait")
  await wait(
    file,
    flag(rest, "--quiet", 10),
    flag(rest, "--max", 60),
    flag(rest, "--timeout", 540),
  );
else if (cmd === "comment") {
  const q = rest.indexOf("--quote");
  const text = rest[0];
  if (!text || q === 0) throw new Error("usage: gdoc.ts comment <file> <text> [--quote <text>]");
  await comment(file, text, q > 0 ? rest[q + 1] : undefined);
} else throw new Error(`unknown command ${cmd}`);
