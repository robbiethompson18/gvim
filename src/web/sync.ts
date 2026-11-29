// Client side of the Docs sync: autosave, polling for remote edits, three-way merge, conflicts.
//
// Invariant: `base` is the markdown the server last confirmed for `baseRevisionId`. Every save
// sends (baseRevisionId, buffer); a "stale" answer means someone else wrote since, so we fetch
// theirs, merge3(base, buffer, theirs) and try again from the new base.
import type {
  ClaudeMergeRequest,
  ClaudeMergeResponse,
  FetchRequest,
  FetchResponse,
  OpenResponse,
  RevResponse,
  SaveRequest,
  SaveResponse,
} from "../core/api.ts";
import { hasConflictMarkers, merge3 } from "../core/merge.ts";
import { apiGet, apiPost, errorText } from "./client.ts";
import type { Editor } from "./editor.ts";
import type { Settings } from "./settings.ts";

export type PillKind = "ok" | "busy" | "dirty" | "note" | "conflict" | "error";

export type Banner =
  | { kind: "conflict"; who: string; busy: boolean }
  | { kind: "claude"; conflictDir: string }
  | { kind: "markers" };

export type SyncUi = {
  pill(kind: PillKind, text: string): void;
  banner(banner: Banner | null): void;
  flash(message: string): void;
};

type Conflict = { oldBase: string; mine: string; theirs: string; withMarkers: string; who: string };
type ErrorState = { text: string; source: "save" | "poll" | "invalid" | "rate" | "fetch" };

const MAX_BACKOFF_MS = 30_000;
const NOTE_MS = 8000;

export class Sync {
  private sessionId: string;
  private base: string;
  private baseRevisionId: string;
  private editor: Editor;
  private ui: SyncUi;
  private settings: Settings;

  private saving = false;
  private merging = false; // remote-change flow in flight
  private queued: { manual: boolean } | null = null; // save requested while busy
  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryMs = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  private invalidHold: string | null = null; // buffer the server rejected; no autosave until it changes
  private error: ErrorState | null = null;
  private note: string | null = null;
  private noteTimer: ReturnType<typeof setTimeout> | null = null;
  private applying = false; // our own buffer replacement is being dispatched

  private conflict: Conflict | null = null;
  private claudeBusy = false;
  private claudeDir: string | null = null; // Claude merged; autosave paused until `:w`

  constructor(open: OpenResponse, editor: Editor, ui: SyncUi, settings: Settings) {
    this.sessionId = open.sessionId;
    this.base = open.markdown;
    this.baseRevisionId = open.revisionId;
    this.editor = editor;
    this.ui = ui;
    this.settings = settings;
    this.render();
  }

  dirty(): boolean {
    return this.editor.text() !== this.base;
  }

  // Called from the editor's update listener for every doc change, ours or the user's.
  onBufferChanged(): void {
    const text = this.editor.text();
    if (!this.applying) this.setNote(null);
    if (this.invalidHold !== null && text !== this.invalidHold) {
      this.invalidHold = null;
      if (this.error?.source === "invalid") this.error = null;
    }
    // Markers deleted by hand: the conflict is resolved.
    if (this.conflict && !this.claudeDir && !hasConflictMarkers(text)) this.conflict = null;
    this.render();
    this.scheduleAutosave();
  }

  settingsChanged(): void {
    if (this.autosaveTimer !== null) {
      clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
    }
    this.scheduleAutosave();
    this.startPolling();
  }

  // ---- saving -------------------------------------------------------------------------------

  private autosaveAllowed(): boolean {
    const text = this.editor.text();
    return (
      this.settings.autosave &&
      !this.claudeDir &&
      !hasConflictMarkers(text) &&
      this.invalidHold !== text &&
      this.retryTimer === null
    );
  }

  private scheduleAutosave(): void {
    if (this.autosaveTimer !== null || !this.dirty() || !this.autosaveAllowed()) return;
    this.autosaveTimer = setTimeout(() => {
      this.autosaveTimer = null;
      if (this.dirty() && this.autosaveAllowed()) void this.save(false);
    }, this.settings.autosaveMs);
  }

  async save(manual: boolean): Promise<void> {
    if (manual && this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.saving || this.merging || this.claudeBusy) {
      this.queued = { manual: manual || (this.queued?.manual ?? false) };
      return;
    }
    const sent = this.editor.text();
    if (hasConflictMarkers(sent)) {
      if (manual) this.ui.flash("E: conflict markers present; resolve them before :w");
      return;
    }

    this.saving = true;
    this.render();
    let res: SaveResponse;
    try {
      const body: SaveRequest = {
        sessionId: this.sessionId,
        baseRevisionId: this.baseRevisionId,
        markdown: sent,
      };
      res = await apiPost<SaveResponse>("/api/save", body);
    } catch (e) {
      this.saving = false;
      this.error = { text: `Error: ${errorText(e)}`, source: "save" };
      this.scheduleRetry(1000, manual);
      this.render();
      return;
    }
    this.saving = false;

    switch (res.status) {
      case "saved":
      case "noop": {
        this.base = sent;
        this.baseRevisionId = res.revisionId;
        this.retryMs = 0;
        if (this.error?.source === "save" || this.error?.source === "rate") this.error = null;
        if (manual) {
          this.claudeDir = null;
          this.conflict = null;
        }
        if (res.status === "saved") {
          const canonical = res.canonicalMarkdown;
          if (canonical !== undefined) {
            // Untouched since we sent it: adopt Docs' normalization. Otherwise keep the newer
            // edits; the next save carries them on top of the canonical base.
            if (this.editor.text() === sent) this.apply(canonical, "remote");
            this.base = canonical;
          }
          if (res.warning) this.setNote(`Saved: ${res.warning}`);
        }
        break;
      }
      case "stale": {
        const outcome = await this.remoteChange();
        if (outcome === "clean" && this.dirty()) {
          this.queued = { manual: manual || (this.queued?.manual ?? false) };
        }
        break;
      }
      case "invalid":
        this.invalidHold = sent;
        this.error = { text: `Error: ${res.error}`, source: "invalid" };
        break;
      case "rate_limited":
        this.error = { text: "Rate limited, retrying", source: "rate" };
        this.scheduleRetry(res.retryAfterMs, manual);
        break;
    }
    this.render();
    this.drainQueue();
  }

  private drainQueue(): void {
    const queued = this.queued;
    this.queued = null;
    if (queued && (queued.manual || this.dirty())) void this.save(queued.manual);
    else this.scheduleAutosave();
  }

  // Back off from firstMs, doubling on each consecutive failure, capped at 30s.
  private scheduleRetry(firstMs: number, manual: boolean): void {
    this.retryMs =
      this.retryMs === 0
        ? Math.min(firstMs, MAX_BACKOFF_MS)
        : Math.min(Math.max(this.retryMs * 2, firstMs), MAX_BACKOFF_MS);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (manual || this.dirty()) void this.save(manual);
    }, this.retryMs);
  }

  // ---- remote changes -----------------------------------------------------------------------

  startPolling(): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.poll().finally(() => this.startPolling());
    }, this.settings.pollMs);
  }

  async poll(): Promise<void> {
    if (document.visibilityState === "hidden") return;
    if (this.saving || this.merging || this.claudeBusy) return;
    // Mid-conflict: let the user finish; the next save will come back stale and merge then.
    if (hasConflictMarkers(this.editor.text())) return;
    let rev: RevResponse;
    try {
      rev = await apiGet<RevResponse>(`/api/rev?session=${encodeURIComponent(this.sessionId)}`);
    } catch (e) {
      this.error = { text: `Error: ${errorText(e)}`, source: "poll" };
      this.render();
      return;
    }
    if (this.error?.source === "poll") {
      this.error = null;
      this.render();
    }
    if (rev.revisionId !== this.baseRevisionId && !this.saving && !this.merging) {
      await this.remoteChange();
      this.drainQueue();
    }
  }

  private async fetchTheirs(): Promise<FetchResponse> {
    const body: FetchRequest = { sessionId: this.sessionId };
    return apiPost<FetchResponse>("/api/fetch", body);
  }

  private async remoteChange(): Promise<"none" | "clean" | "conflict" | "error"> {
    if (this.merging) return "none";
    this.merging = true;
    try {
      const theirs = await this.fetchTheirs();
      if (this.error?.source === "fetch") this.error = null;
      if (theirs.revisionId === this.baseRevisionId) return "none";
      const oldBase = this.base;
      const mine = this.editor.text();
      const merged = merge3(oldBase, mine, theirs.markdown);
      const who = theirs.lastModifyingUser ?? "someone";
      this.base = theirs.markdown;
      this.baseRevisionId = theirs.revisionId;
      this.apply(merged.text, "remote");
      if (merged.clean) {
        this.setNote(`Remote edit by ${who} — merged`);
        return "clean";
      }
      this.conflict = { oldBase, mine, theirs: theirs.markdown, withMarkers: merged.text, who };
      this.claudeDir = null;
      return "conflict";
    } catch (e) {
      this.error = { text: `Error: ${errorText(e)}`, source: "fetch" };
      return "error";
    } finally {
      this.merging = false;
      this.render();
    }
  }

  // ---- conflict resolution ------------------------------------------------------------------

  keepMine(): void {
    if (!this.conflict) return;
    this.resolveWith(this.conflict.mine);
  }

  takeTheirs(): void {
    if (!this.conflict) return;
    this.resolveWith(this.conflict.theirs);
  }

  private resolveWith(text: string): void {
    this.conflict = null;
    this.claudeDir = null;
    this.apply(text, "undoable");
    this.render();
    this.scheduleAutosave();
  }

  async mergeWithClaude(): Promise<void> {
    const conflict = this.conflict;
    if (!conflict || this.claudeBusy) return;
    this.claudeBusy = true;
    this.render();
    const sentBuffer = this.editor.text();
    try {
      const body: ClaudeMergeRequest = {
        sessionId: this.sessionId,
        base: conflict.oldBase,
        mine: conflict.mine,
        theirs: conflict.theirs,
        withMarkers: conflict.withMarkers,
      };
      const res = await apiPost<ClaudeMergeResponse>("/api/claude-merge", body);
      if (this.editor.text() !== sentBuffer) {
        this.ui.flash("Edits made during the Claude merge were replaced (u to get them back)");
      }
      this.claudeDir = res.conflictDir;
      this.apply(res.merged, "undoable");
    } catch (e) {
      this.ui.flash(`Claude merge failed: ${errorText(e)}`);
    } finally {
      this.claudeBusy = false;
      this.render();
      this.drainQueue();
    }
  }

  // `:e!` (force) or `:e`: drop local changes and reload the server's version.
  async reload(force: boolean): Promise<void> {
    if (!force && this.dirty()) {
      this.ui.flash("E37: No write since last change (add ! to override)");
      return;
    }
    if (this.saving || this.merging || this.claudeBusy) {
      this.ui.flash("Busy syncing; try :e! again in a moment");
      return;
    }
    this.merging = true;
    try {
      const theirs = await this.fetchTheirs();
      this.base = theirs.markdown;
      this.baseRevisionId = theirs.revisionId;
      this.conflict = null;
      this.claudeDir = null;
      this.invalidHold = null;
      this.error = null;
      this.apply(theirs.markdown, "undoable");
      this.ui.flash("Reloaded from Google Docs");
    } catch (e) {
      this.ui.flash(`Reload failed: ${errorText(e)}`);
    } finally {
      this.merging = false;
      this.render();
    }
  }

  // ---- helpers ------------------------------------------------------------------------------

  private apply(text: string, mode: "remote" | "undoable"): void {
    this.applying = true;
    try {
      this.editor.replace(text, mode);
    } finally {
      this.applying = false;
    }
  }

  private setNote(note: string | null): void {
    if (this.noteTimer !== null) clearTimeout(this.noteTimer);
    this.noteTimer = null;
    this.note = note;
    if (note !== null) {
      this.noteTimer = setTimeout(() => {
        this.note = null;
        this.noteTimer = null;
        this.render();
      }, NOTE_MS);
    }
  }

  private render(): void {
    const text = this.editor.text();
    const markers = hasConflictMarkers(text);
    const dirty = text !== this.base;

    if (this.error) this.ui.pill("error", this.error.text);
    else if (markers) this.ui.pill("conflict", "Conflict");
    else if (this.note) this.ui.pill("note", this.note);
    else if (this.saving) this.ui.pill("busy", "Saving…");
    else if (this.claudeDir && dirty) this.ui.pill("dirty", "Unsaved (review, then :w)");
    else if (dirty) this.ui.pill("dirty", "Unsaved");
    else this.ui.pill("ok", "Saved");

    if (markers && this.conflict) {
      this.ui.banner({ kind: "conflict", who: this.conflict.who, busy: this.claudeBusy });
    } else if (this.claudeDir) {
      this.ui.banner({ kind: "claude", conflictDir: this.claudeDir });
    } else if (markers) {
      this.ui.banner({ kind: "markers" });
    } else {
      this.ui.banner(null);
    }
  }
}
