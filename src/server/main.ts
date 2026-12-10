// gvim local server: serves the editor (dist/web) and proxies the Docs API with the sync
// engine in src/core. Listens on 127.0.0.1:7108; Caddy maps docvim.localhost / gvim.localhost.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { extname, join, normalize } from "node:path";
import type {
  ClaudeMergeRequest,
  ClaudeMergeResponse,
  CommentRequest,
  CommentResponse,
  FetchRequest,
  FetchResponse,
  MirrorRequest,
  OpenRequest,
  OpenResponse,
  RevResponse,
  SaveRequest,
  SaveResponse,
} from "../core/api.ts";
import { extractNewFootnotes, SENTINEL } from "../core/footnotes.ts";
import {
  DocShapeError,
  type DocsDocumentJson,
  flattenTabs,
  tabToBlocks,
} from "../core/fromDocs.ts";
import { parse, serialize } from "../core/markdown.ts";
import { hasConflictMarkers } from "../core/merge.ts";
import { type Block, sameBlocks } from "../core/model.ts";
import { injectNotes, type Note, splitNotes } from "../core/notes.ts";
import { planUpdate } from "../core/plan.ts";
import { TabGoneError, UserError } from "./errors.ts";
import {
  AuthError,
  authStatus,
  batchUpdate,
  batchUpdateWithReplies,
  createComment,
  finishLogin,
  GoogleApiError,
  getDocument,
  getRevisionId,
  isRateLimited,
  isStaleRevision,
  lastModifyingUser,
  loginUrl,
  PORT,
} from "./google.ts";
import { createMirrors } from "./mirror.ts";

const PUBLIC_ORIGIN = "http://docvim.localhost";
const WEB_ROOT = join(import.meta.dirname, "../../dist/web");
const STATE_DIR = join(homedir(), ".local/state/gvim");
const LOG_FILE = join(STATE_DIR, "sync.jsonl");
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? join(homedir(), ".local/bin/claude");
mkdirSync(STATE_DIR, { recursive: true });

// Every request/response pair that touches a doc, so a bad sync can be replayed.
function log(event: Record<string, unknown>): void {
  appendFileSync(LOG_FILE, `${JSON.stringify({ t: new Date().toISOString(), ...event })}\n`);
}

// ---------- sessions ----------

type Session = {
  docId: string;
  tabId: string;
  // Block[] per revision we've seen, so a save can diff against exactly what the client had.
  models: Map<string, Block[]>;
};
const sessions = new Map<string, Session>();
const MODELS_PER_SESSION = 50;

function remember(session: Session, revisionId: string, blocks: Block[]): void {
  session.models.set(revisionId, blocks);
  while (session.models.size > MODELS_PER_SESSION) {
    const oldest = session.models.keys().next().value;
    if (oldest === undefined) break;
    session.models.delete(oldest);
  }
}

function parseDocUrl(raw: string): { docId: string; tabId: string | null } {
  const url = new URL(raw.trim());
  const docId = /\/document\/d\/([a-zA-Z0-9_-]+)/.exec(url.pathname)?.[1];
  if (!docId) throw new UserError(`not a Google Docs link: ${raw}`);
  return { docId, tabId: url.searchParams.get("tab") };
}

function tabBlocks(doc: DocsDocumentJson, tabId: string): Block[] {
  const tab = flattenTabs(doc).find((t) => t.info.tabId === tabId);
  if (!tab) throw new TabGoneError(`tab ${tabId} not found in doc`);
  return tabToBlocks(tab.tab);
}

// ---------- handlers ----------

async function open(req: OpenRequest): Promise<OpenResponse> {
  const { docId, tabId: wantTab } = parseDocUrl(req.url);
  const doc = await getDocument(docId);
  const tabs = flattenTabs(doc);
  const tab = wantTab ? tabs.find((t) => t.info.tabId === wantTab) : tabs[0];
  if (!tab) throw new UserError(`tab ${wantTab} not found in doc`);
  const blocks = tabToBlocks(tab.tab);
  // docId and tabId ride in the id so a session survives a server restart (see sessionFor).
  const sessionId = `${docId}:${tab.info.tabId}:${randomUUID()}`;
  const session: Session = { docId, tabId: tab.info.tabId, models: new Map() };
  remember(session, doc.revisionId, blocks);
  sessions.set(sessionId, session);
  const notes = readNotes(session);
  const markdown = injectNotes(serialize(blocks), notes.notes);
  log({ kind: "open", docId, tabId: session.tabId, revisionId: doc.revisionId });
  return {
    sessionId,
    docId,
    tabId: session.tabId,
    docTitle: doc.title,
    tabTitle: tab.info.title,
    tabs: tabs.map((t) => t.info),
    docUrl: `https://docs.google.com/document/d/${docId}/edit?tab=${session.tabId}`,
    markdown,
    revisionId: composeRev(doc.revisionId, notes.version),
  };
}

function sessionFor(id: string | null | undefined): Session {
  const existing = id ? sessions.get(id) : undefined;
  if (existing) return existing;
  // Unknown id, e.g. after a server restart: rebuild it with an empty model cache. A save then
  // fetches the doc and proceeds only if it's still at the client's base revision.
  const [docId, tabId] = id?.split(":") ?? [];
  if (!id || !docId || !tabId) throw new UserError("unknown session — reload the page");
  const session: Session = { docId, tabId, models: new Map() };
  sessions.set(id, session);
  return session;
}

async function fetchLatest(req: FetchRequest): Promise<FetchResponse> {
  const session = sessionFor(req.sessionId);
  const [doc, user] = await Promise.all([
    getDocument(session.docId),
    lastModifyingUser(session.docId),
  ]);
  const blocks = tabBlocks(doc, session.tabId);
  remember(session, doc.revisionId, blocks);
  const notes = readNotes(session);
  return {
    markdown: injectNotes(serialize(blocks), notes.notes),
    revisionId: composeRev(doc.revisionId, notes.version),
    lastModifyingUser: user,
  };
}

// ---------- local notes (src/core/notes.ts) ----------
// Clients see revisionId = "<Docs revision>~n<notes version>", so a notes-only change looks like
// a new revision: the browser's poll picks it up and merges, and a save from a client that
// hasn't seen the latest notes comes back stale instead of silently dropping them.

type StoredNotes = { version: number; notes: Note[] };

const notesFile = (s: Session) => join(STATE_DIR, s.docId, `${s.tabId}.notes.json`);

function readNotes(session: Session): StoredNotes {
  try {
    return JSON.parse(readFileSync(notesFile(session), "utf8")) as StoredNotes;
  } catch {
    return { version: 0, notes: [] };
  }
}

// Bump the version only when what a reader sees changes (texts or anchors), not when a note
// merely shifted down because lines were added above it.
function storeNotes(session: Session, stored: StoredNotes, notes: Note[]): number {
  const visible = (ns: Note[]) => JSON.stringify(ns.map((n) => [n.text, n.after]));
  const changed = visible(notes) !== visible(stored.notes);
  const version = changed ? stored.version + 1 : stored.version;
  if (changed || JSON.stringify(notes) !== JSON.stringify(stored.notes)) {
    mkdirSync(join(STATE_DIR, session.docId), { recursive: true });
    writeFileSync(notesFile(session), `${JSON.stringify({ version, notes }, null, 1)}\n`);
  }
  return version;
}

function composeRev(docRevision: string, notesVersion: number): string {
  return `${docRevision}~n${notesVersion}`;
}

async function currentRev(session: Session): Promise<string> {
  return composeRev(await getRevisionId(session.docId), readNotes(session).version);
}

function splitRev(rev: string): { docRev: string; notesVersion: number } {
  const at = rev.lastIndexOf("~n");
  if (at === -1) return { docRev: rev, notesVersion: 0 };
  return { docRev: rev.slice(0, at), notesVersion: Number(rev.slice(at + 2)) };
}

async function save(req: SaveRequest): Promise<SaveResponse> {
  const session = sessionFor(req.sessionId);
  if (hasConflictMarkers(req.markdown))
    return { status: "invalid", error: "resolve the conflict markers first" };
  const { docRev, notesVersion } = splitRev(req.baseRevisionId);
  const stored = readNotes(session);
  if (notesVersion !== stored.version) return { status: "stale" };
  const { docMarkdown, notes } = splitNotes(req.markdown);
  const version = storeNotes(session, stored, notes);
  const res = await saveDoc(session, docRev, docMarkdown);
  if (res.status === "noop")
    return { status: "noop", revisionId: composeRev(res.revisionId, version) };
  if (res.status !== "saved") return res;
  const out: SaveResponse = { ...res, revisionId: composeRev(res.revisionId, version) };
  if (res.canonicalMarkdown !== undefined)
    out.canonicalMarkdown = injectNotes(res.canonicalMarkdown, notes);
  return out;
}

async function saveDoc(
  session: Session,
  baseRevisionId: string,
  markdown: string,
): Promise<SaveResponse> {
  const req = { baseRevisionId, markdown };

  let base = session.models.get(req.baseRevisionId);
  if (!base) {
    const doc = await getDocument(session.docId);
    if (doc.revisionId !== req.baseRevisionId) return { status: "stale" };
    base = tabBlocks(doc, session.tabId);
    remember(session, doc.revisionId, base);
  }

  const footnotes = extractNewFootnotes(req.markdown);
  if (footnotes.notes.length > 0 && req.markdown.includes(SENTINEL))
    return {
      status: "invalid",
      error: "delete the stray ⁂ (left by a failed footnote save) first",
    };
  const next = parse(footnotes.markdown);
  const plan = planUpdate(base, next, session.tabId);
  if (!plan.ok) return { status: "invalid", error: plan.error };
  if (plan.requests.length === 0) return { status: "noop", revisionId: req.baseRevisionId };

  const entry = {
    kind: "save",
    docId: session.docId,
    tabId: session.tabId,
    base: req.baseRevisionId,
  };
  let revisionId: string;
  try {
    revisionId = await batchUpdate(session.docId, plan.requests, req.baseRevisionId);
  } catch (err) {
    if (isStaleRevision(err)) {
      log({ ...entry, result: "stale" });
      return { status: "stale" };
    }
    if (isRateLimited(err)) return { status: "rate_limited", retryAfterMs: 5000 };
    log({ ...entry, result: "error", error: String(err), requests: plan.requests });
    throw err;
  }
  if (footnotes.notes.length > 0) {
    revisionId = await createFootnotes(session, footnotes.notes);
    log({ ...entry, result: "footnotes", notes: footnotes.notes, revisionId });
  } else {
    remember(session, revisionId, next);
  }

  // Check that the doc now really says what the buffer says. If Docs normalized something,
  // adopt its version so the next save doesn't keep re-sending the difference.
  const doc = await getDocument(session.docId);
  let response: SaveResponse = { status: "saved", revisionId };
  if (doc.revisionId === revisionId) {
    const actual = tabBlocks(doc, session.tabId);
    if (footnotes.notes.length > 0) {
      // The buffer still says ^[…]; hand back the real footnote placeholders.
      remember(session, revisionId, actual);
      response = { status: "saved", revisionId, canonicalMarkdown: serialize(actual) };
    } else if (!sameBlocks(actual, next)) {
      remember(session, revisionId, actual);
      response = {
        status: "saved",
        revisionId,
        canonicalMarkdown: serialize(actual),
        warning: "Docs stored this slightly differently; buffer updated to match",
      };
      log({
        ...entry,
        result: "mismatch",
        requests: plan.requests,
        sent: req.markdown,
        actual: serialize(actual),
      });
    }
  }
  log({ ...entry, result: "saved", revisionId, requests: plan.requests });
  return response;
}

// Swap each SENTINEL the text save left in the tab for a real footnote holding its note.
// Positions come from a fresh read, so an edit that landed in between can't skew them.
async function createFootnotes(session: Session, notes: string[]): Promise<string> {
  const doc = await getDocument(session.docId);
  const tab = flattenTabs(doc).find((t) => t.info.tabId === session.tabId)?.tab;
  const at: number[] = [];
  for (const el of tab?.documentTab?.body.content ?? [])
    for (const part of el.paragraph?.elements ?? []) {
      const text = part.textRun?.content ?? "";
      for (let i = text.indexOf(SENTINEL); i !== -1; i = text.indexOf(SENTINEL, i + 1))
        at.push((part.startIndex ?? 0) + i);
    }
  if (at.length !== notes.length)
    throw new Error(`expected ${notes.length} footnote markers in the doc, found ${at.length}`);
  const tabId = session.tabId;
  // Bottom-up, so earlier indices stay valid. The reference takes the sentinel's one index.
  const bottomUp = at.map((index, k) => ({ index, note: notes[k] ?? "" })).reverse();
  const created = await batchUpdateWithReplies(
    session.docId,
    bottomUp.flatMap(({ index }) => [
      { deleteContentRange: { range: { startIndex: index, endIndex: index + 1, tabId } } },
      { createFootnote: { location: { index, tabId } } },
    ]),
    doc.revisionId,
  );
  const ids = created.replies.flatMap((r) =>
    r.createFootnote?.footnoteId ? [r.createFootnote.footnoteId] : [],
  );
  if (ids.length !== notes.length) throw new Error("createFootnote returned no footnote id");
  // A new footnote's content is " \n"; type the note after the leading space, as Docs' UI does.
  const filled = await batchUpdateWithReplies(
    session.docId,
    bottomUp.map(({ note }, k) => ({
      insertText: { location: { segmentId: ids[k], index: 1, tabId }, text: note },
    })),
    created.revisionId,
  );
  return filled.revisionId;
}

async function claudeMerge(req: ClaudeMergeRequest): Promise<ClaudeMergeResponse> {
  const session = sessionFor(req.sessionId);
  const dir = join(STATE_DIR, session.docId, new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "base.md"), req.base);
  writeFileSync(join(dir, "mine.md"), req.mine);
  writeFileSync(join(dir, "theirs.md"), req.theirs);
  writeFileSync(join(dir, "with-markers.md"), req.withMarkers);
  const prompt = `You are resolving a merge conflict in a Google Doc that is being edited as markdown.
Files in ${dir}:
- base.md: the version both sides started from
- mine.md: my local edits (not yet saved)
- theirs.md: the version someone else saved to the doc meanwhile
- with-markers.md: a three-way merge with git-style conflict markers where both sides edited the same lines

Produce the merged document: keep every change from both sides, and where both changed the same text, combine them so neither side's intent is lost (prefer mine only when they truly contradict).

Rules: each line is one paragraph; keep placeholders like ⟦…⟧ and ⟪…⟫ exactly as they appear, each exactly once, in their original order; output no conflict markers.
Print ONLY the merged document between <merged> and </merged> tags, nothing else.`;
  writeFileSync(join(dir, "prompt.txt"), prompt);
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(CLAUDE_BIN, ["-p", "--allowedTools", "Read"], { cwd: dir });
    let out = "";
    let errOut = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      errOut += d;
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(out)
        : reject(new Error(`claude exited ${code}: ${errOut.slice(0, 500)}`)),
    );
    child.stdin.end(prompt);
  });
  writeFileSync(join(dir, "claude-output.txt"), stdout);
  const merged = /<merged>\n?([\s\S]*?)\n?<\/merged>/.exec(stdout)?.[1];
  if (merged === undefined)
    throw new Error(`claude gave no <merged> block (see ${dir}/claude-output.txt)`);
  writeFileSync(join(dir, "merged.md"), merged);
  log({ kind: "claude-merge", docId: session.docId, dir });
  return { merged, conflictDir: dir };
}

// ---------- file mirrors (mirror.ts) ----------

const mirrors = createMirrors(
  {
    open: (url) => open({ url }),
    fetch: (sessionId) => fetchLatest({ sessionId }),
    save: (sessionId, baseRevisionId, markdown) => save({ sessionId, baseRevisionId, markdown }),
    rev: (sessionId) => currentRev(sessionFor(sessionId)),
    log,
  },
  STATE_DIR,
);

// ---------- http ----------

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function serveStatic(res: ServerResponse, pathname: string): void {
  const rel = pathname === "/" || pathname === "/open" ? "/index.html" : pathname;
  const file = normalize(join(WEB_ROOT, rel));
  if (!file.startsWith(WEB_ROOT) || !existsSync(file)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}

async function readBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

const routes: Record<string, (req: IncomingMessage, url: URL) => Promise<unknown>> = {
  "GET /api/auth": async (_req, url) => ({
    ...authStatus(),
    loginUrl: loginUrl(url.searchParams.get("returnTo") ?? `${PUBLIC_ORIGIN}/`),
  }),
  "POST /api/open": async (req) => open(await readBody(req)),
  "GET /api/rev": async (_req, url): Promise<RevResponse> => {
    return { revisionId: await currentRev(sessionFor(url.searchParams.get("session"))) };
  },
  "POST /api/fetch": async (req) => fetchLatest(await readBody(req)),
  "POST /api/save": async (req) => save(await readBody(req)),
  "POST /api/claude-merge": async (req) => claudeMerge(await readBody(req)),
  "POST /api/mirror": async (req) => mirrors.ensure((await readBody<MirrorRequest>(req)).url),
  "GET /api/mirrors": async () => mirrors.list(),
  "POST /api/comment": async (req): Promise<CommentResponse> => {
    const body = await readBody<CommentRequest>(req);
    const session = sessionFor(body.sessionId);
    if (!body.content?.trim()) throw new UserError("empty comment");
    const commentId = await createComment(session.docId, body.content, body.quote);
    log({ kind: "comment", docId: session.docId, commentId, content: body.content });
    return { commentId };
  },
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", PUBLIC_ORIGIN);
  try {
    if (url.pathname === "/oauth/callback") {
      const code = url.searchParams.get("code");
      if (!code) throw new UserError(`sign-in failed: ${url.searchParams.get("error")}`);
      await finishLogin(code);
      const back = url.searchParams.get("state") ?? `${PUBLIC_ORIGIN}/`;
      res.writeHead(302, { location: back.startsWith(PUBLIC_ORIGIN) ? back : `${PUBLIC_ORIGIN}/` });
      res.end();
      return;
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (route) {
      sendJson(res, 200, await route(req, url));
      return;
    }
    serveStatic(res, url.pathname);
  } catch (err) {
    const status =
      err instanceof AuthError
        ? 401
        : err instanceof UserError || err instanceof DocShapeError
          ? 400
          : 500;
    if (status === 500) console.error(err);
    const message =
      err instanceof GoogleApiError && err.status === 404
        ? "doc not found, or this Google account can't open it"
        : err instanceof Error
          ? err.message
          : String(err);
    sendJson(res, status, { status: "error", error: message });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`gvim listening on 127.0.0.1:${PORT} → ${PUBLIC_ORIGIN}`);
  mirrors.resume();
});
