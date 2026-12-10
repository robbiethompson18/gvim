// File mirrors: a Docs tab kept in sync with a local markdown file in the file dialect
// (docs/file-mirror.md), so Robbie can write in VS Code. Saving the file pushes it through the
// same save path the browser editor uses; a change to the doc is merged into the file.
//
// A mirror is one more client of the doc. It holds the line-dialect markdown of the revision the
// file is based on and translates in both directions (src/core/filemd.ts).

import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unwatchFile,
  watchFile,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  FetchResponse,
  MirrorInfo,
  MirrorState,
  OpenResponse,
  SaveResponse,
} from "../core/api.ts";
import { applyFile, editedFrom, type FrontMatter, hasFileConflict } from "../core/filemd.ts";
import { merge3 } from "../core/merge.ts";
import { TabGoneError } from "./errors.ts";
import { conflictFile, type FileView, fileView } from "./format.ts";

export type DocApi = {
  open(url: string): Promise<OpenResponse>;
  fetch(sessionId: string): Promise<FetchResponse>;
  save(sessionId: string, baseRevisionId: string, markdown: string): Promise<SaveResponse>;
  rev(sessionId: string): Promise<string>;
  log(event: Record<string, unknown>): void;
};

// One revision of the tab: its line-dialect markdown, the file text that shows it, and the lens
// that reads an edited file back against it.
type Version = FileView & { rev: string; line: string };

type Entry = { path: string; docUrl: string; title: string };

type Mirror = Entry & {
  key: string; // "<docId>:<tabId>"
  sessionId: string;
  front: FrontMatter;
  // What his editor last saved, then each version written to the file since (editedFrom). The
  // last one is what the file is based on.
  history: Version[];
  // Remote changes a stale save lacked and the merge put back; missing again means he means it.
  resurrected: Set<string>;
  rejected: string | null; // file text the server refused, so it isn't sent again
  state: MirrorState;
  message: string;
  notified: string; // the problem he was last told about, "" once the mirror is ok again
  lastActive: number;
  lastPolled: number;
  queue: Promise<void>;
};

const MIRROR_DIR = process.env.GVIM_MIRROR_DIR ?? join(homedir(), "gdocs");
const HISTORY_MAX = 30;
const POLL_MS = 5_000;
const IDLE_POLL_MS = 60_000;
const IDLE_AFTER_MS = 10 * 60_000;
const DORMANT_AFTER_MS = 7 * 24 * 3600_000;

function slug(text: string): string {
  const s = text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s.slice(0, 80) || "untitled";
}

function notify(message: string): void {
  execFile(
    "osascript",
    ["-e", `display notification ${JSON.stringify(message)} with title "gvim"`],
    () => {},
  );
}

export function createMirrors(api: DocApi, stateDir: string) {
  const registryFile = join(stateDir, "mirrors.json");
  const mirrors = new Map<string, Mirror>();

  const baseFile = (key: string) => join(stateDir, key.replace(":", "/")).concat(".mirror.json");

  function readRegistry(): Record<string, Entry> {
    try {
      return JSON.parse(readFileSync(registryFile, "utf8")) as Record<string, Entry>;
    } catch {
      return {};
    }
  }

  function writeRegistry(): void {
    const entries = Object.fromEntries(
      [...mirrors.values()].map((m) => [m.key, { path: m.path, docUrl: m.docUrl, title: m.title }]),
    );
    writeFileSync(registryFile, `${JSON.stringify(entries, null, 1)}\n`);
  }

  const current = (m: Mirror): Version => m.history[m.history.length - 1] as Version;

  async function version(m: Mirror, rev: string, line: string): Promise<Version> {
    return { rev, line, ...(await fileView(line, m.front)) };
  }

  // The base survives a restart, so edits made while the server was down still merge.
  function persist(m: Mirror): void {
    const { rev, line } = current(m);
    mkdirSync(dirname(baseFile(m.key)), { recursive: true });
    writeFileSync(baseFile(m.key), JSON.stringify({ rev, line }));
  }

  // Replace, never truncate: an editor reading mid-write would see half a file.
  function writeFile(m: Mirror, text: string): void {
    const tmp = `${m.path}.gvim-tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, m.path);
  }

  // One notification per problem, not per failed attempt. `quiet` records a problem without
  // telling him, so that a later one he does need to hear about still notifies.
  function setState(m: Mirror, state: MirrorState, message = "", quiet = false): void {
    if (state === "ok") m.notified = "";
    else if (!quiet && m.notified !== `${state}: ${message}`) {
      m.notified = `${state}: ${message}`;
      notify(`${tildePath(m)}: ${message}`);
    }
    m.state = state;
    m.message = message;
  }

  const tildePath = (m: Mirror) => m.path.replace(homedir(), "~");

  function info(m: Mirror): MirrorInfo {
    return { path: m.path, docUrl: m.docUrl, title: m.title, state: m.state, message: m.message };
  }

  function stop(m: Mirror): void {
    unwatchFile(m.path);
    mirrors.delete(m.key);
    rmSync(baseFile(m.key), { force: true });
    writeRegistry();
    api.log({ kind: "mirror-stop", key: m.key, path: m.path });
  }

  async function writeConflict(
    m: Mirror,
    merged: string,
    rev: string,
    line: string,
  ): Promise<void> {
    const text = await conflictFile(merged, m.front);
    const theirs = await version(m, rev, line);
    writeFile(m, text);
    if (hasFileConflict(text)) {
      // Once he resolves the markers, the file is "theirs plus his choices".
      m.history = [{ ...theirs, file: text }];
      setState(m, "conflict", "merge conflict: resolve the markers and save");
    } else {
      // Every conflict was in something the file doesn't show. The file now holds his edits on
      // top of theirs, and the next sync (this write triggers it) pushes them.
      m.history = [theirs];
    }
    persist(m);
    api.log({ kind: "mirror-conflict", key: m.key, rev, markers: hasFileConflict(text) });
  }

  async function syncOnce(m: Mirror, reason: "file" | "poll"): Promise<void> {
    if (mirrors.get(m.key) !== m) return; // stopped while this sync was queued
    if (!existsSync(m.path)) {
      stop(m);
      return;
    }
    const disk = readFileSync(m.path, "utf8");
    const base = current(m);
    if (reason === "file" && disk === base.file) return; // our own write
    if (hasFileConflict(disk)) {
      setState(m, "conflict", "merge conflict: resolve the markers and save");
      return;
    }
    if (disk === m.rejected) return;

    // His edits as line markdown on top of `base`, or null when the file says what base says.
    let mine: string | null = null;
    let editorLine = base.line; // what his buffer holds
    let missing: string[] = [];
    if (disk !== base.file) {
      const from = editedFrom(m.history, disk, m.resurrected);
      const origin = m.history[from.index] as Version;
      const applied = from.applied;
      if (origin !== base) {
        // Saved from a buffer that predates remote changes we wrote: merge, don't revert them.
        const merged = merge3(origin.line, applied.line, base.line);
        api.log({
          kind: "mirror-stale-buffer",
          key: m.key,
          behind: m.history.length - 1 - from.index,
        });
        if (!merged.clean) {
          await writeConflict(m, merged.text, base.rev, base.line);
          return;
        }
        mine = merged.text;
        editorLine = applied.line;
        missing = from.missing;
      } else if (applied.changed) {
        mine = applied.line;
        editorLine = applied.line;
      }
    }

    m.lastPolled = Date.now();
    if (mine === null) {
      const rev = await api.rev(m.sessionId);
      if (rev === base.rev) {
        // Same content, different text (an unformatted save, comments left by a resolved conflict).
        if (disk.includes("<!-- prettier-ignore-")) writeFile(m, base.file);
        else base.file = disk;
        setState(m, "ok");
        return;
      }
      const theirs = await api.fetch(m.sessionId);
      const next = await version(m, theirs.revisionId, theirs.markdown);
      m.history = [...m.history, next].slice(-HISTORY_MAX);
      if (next.file !== disk) writeFile(m, next.file);
      persist(m);
      m.lastActive = Date.now();
      setState(m, "ok");
      api.log({ kind: "mirror-pull", key: m.key, rev: next.rev, lossy: next.lens.lossy });
      return;
    }

    m.lastActive = Date.now();
    let baseRev = base.rev;
    let baseLine = base.line;
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await api.save(m.sessionId, baseRev, mine);
      if (res.status === "saved" || res.status === "noop") {
        const finalLine = res.status === "saved" ? (res.canonicalMarkdown ?? mine) : mine;
        const next = await version(m, res.revisionId, finalLine);
        // Leave his text alone when it already says this; he may be typing again.
        const same = !applyFile(next.lens, disk).changed && !disk.includes("<!-- prettier-ignore-");
        if (same) next.file = disk;
        else writeFile(m, next.file);
        // If we changed the file under him, his buffer may still hold what he saved.
        m.history = same ? [next] : [await version(m, baseRev, editorLine), next];
        m.resurrected = new Set(missing);
        m.rejected = null;
        persist(m);
        setState(m, "ok");
        api.log({ kind: "mirror-push", key: m.key, rev: next.rev, status: res.status });
        return;
      }
      if (res.status === "invalid") {
        m.rejected = disk;
        setState(m, "error", `Docs can't take this edit: ${res.error}`);
        api.log({ kind: "mirror-invalid", key: m.key, error: res.error });
        return;
      }
      if (res.status === "rate_limited") {
        await new Promise((resolve) => setTimeout(resolve, res.retryAfterMs));
        continue;
      }
      // stale: the doc moved since our base. Merge their version into his.
      const theirs = await api.fetch(m.sessionId);
      const merged = merge3(baseLine, mine, theirs.markdown);
      baseRev = theirs.revisionId;
      baseLine = theirs.markdown;
      if (!merged.clean) {
        await writeConflict(m, merged.text, baseRev, baseLine);
        return;
      }
      mine = merged.text;
    }
    setState(m, "error", "gave up after 5 attempts to save");
  }

  // One sync at a time per mirror; a failure (offline, signed out) shows as its state.
  function sync(m: Mirror, reason: "file" | "poll"): Promise<void> {
    m.queue = m.queue
      .then(() => syncOnce(m, reason))
      .catch((err: unknown) => {
        api.log({ kind: "mirror-error", key: m.key, error: String(err) });
        if (err instanceof TabGoneError) {
          // Nothing to sync with any more. The file stays: it may be the last copy of the tab.
          notify(`${tildePath(m)}: its tab is gone from the doc. Mirror stopped, file kept.`);
          stop(m);
          return;
        }
        // A failed poll is retried by the next one, and the network drops on every sleep and
        // wake. Only a save that didn't reach the doc is worth interrupting him for.
        setState(m, "error", err instanceof Error ? err.message : String(err), reason === "poll");
      });
    return m.queue;
  }

  function start(key: string, entry: Entry, base: { rev: string; line: string }): Mirror {
    const m: Mirror = {
      ...entry,
      key,
      sessionId: `${key}:mirror`,
      front: { gdoc: entry.docUrl, title: entry.title },
      history: [],
      resurrected: new Set(),
      rejected: null,
      state: "ok",
      message: "",
      notified: "",
      lastActive: Date.now(),
      lastPolled: 0,
      queue: Promise.resolve(),
    };
    mirrors.set(key, m);
    m.queue = (async () => {
      m.history = [await version(m, base.rev, base.line)];
    })();
    watchFile(m.path, { interval: 300 }, () => void sync(m, "file"));
    return m;
  }

  function choosePath(key: string, opened: OpenResponse): string {
    const name =
      opened.tabs.length > 1
        ? `${slug(opened.docTitle)}.${slug(opened.tabTitle)}`
        : slug(opened.docTitle);
    const taken = (path: string) =>
      existsSync(path) || [...mirrors.values()].some((m) => m.path === path && m.key !== key);
    const plain = join(MIRROR_DIR, `${name}.md`);
    return taken(plain) ? join(MIRROR_DIR, `${name}-${opened.docId.slice(0, 6)}.md`) : plain;
  }

  // Create the mirror for a Docs link, or bring an existing one up to date.
  async function ensure(url: string): Promise<MirrorInfo> {
    const opened = await api.open(url);
    const key = `${opened.docId}:${opened.tabId}`;
    const existing = mirrors.get(key);
    if (existing && existsSync(existing.path)) {
      await sync(existing, "poll");
      return info(existing);
    }
    const title =
      opened.tabs.length > 1 ? `${opened.docTitle} / ${opened.tabTitle}` : opened.docTitle;
    const entry: Entry = { path: choosePath(key, opened), docUrl: opened.docUrl, title };
    mkdirSync(dirname(entry.path), { recursive: true });
    const m = start(key, entry, { rev: opened.revisionId, line: opened.markdown });
    await m.queue;
    writeFile(m, current(m).file);
    persist(m);
    writeRegistry();
    api.log({ kind: "mirror-start", key, path: m.path, lossy: current(m).lens.lossy });
    return info(m);
  }

  // After a server restart: pick the mirrors back up from their saved bases.
  function resume(): void {
    for (const [key, entry] of Object.entries(readRegistry())) {
      if (!existsSync(entry.path)) continue;
      try {
        const base = JSON.parse(readFileSync(baseFile(key), "utf8")) as {
          rev: string;
          line: string;
        };
        void sync(start(key, entry, base), "poll");
      } catch (err) {
        api.log({ kind: "mirror-error", key, error: `can't resume: ${String(err)}` });
      }
    }
    writeRegistry();
    setInterval(() => {
      const now = Date.now();
      for (const m of mirrors.values()) {
        const every = now - m.lastActive < IDLE_AFTER_MS ? POLL_MS : IDLE_POLL_MS;
        if (now - m.lastPolled < every) continue;
        // Untouched for a week (by him or by a remote change): stop asking Docs about it. Saving
        // the file, or opening the doc in gvim again, wakes it up.
        const touched = statSync(m.path, { throwIfNoEntry: false })?.mtimeMs;
        if (touched !== undefined && now - touched > DORMANT_AFTER_MS) continue;
        void sync(m, "poll");
      }
    }, POLL_MS);
  }

  return { ensure, resume, list: (): MirrorInfo[] => [...mirrors.values()].map(info) };
}
