// Wire types between the browser editor (src/web) and the local server (src/server).

export type TabInfo = { tabId: string; title: string; depth: number };

export type OpenRequest = { url: string };
export type OpenResponse = {
  sessionId: string;
  docId: string;
  tabId: string;
  docTitle: string;
  tabTitle: string;
  tabs: TabInfo[];
  docUrl: string; // link back to the doc (and tab) in Google Docs
  markdown: string;
  revisionId: string;
};

// GET /api/rev?session=<sessionId>
export type RevResponse = { revisionId: string };

export type FetchRequest = { sessionId: string };
export type FetchResponse = {
  markdown: string;
  revisionId: string;
  lastModifyingUser: string | null;
};

export type SaveRequest = { sessionId: string; baseRevisionId: string; markdown: string };
export type SaveResponse =
  // Written. If canonicalMarkdown is set, the doc's real state re-serializes differently from
  // what was sent (e.g. Docs normalized something); the client should adopt it.
  | { status: "saved"; revisionId: string; canonicalMarkdown?: string; warning?: string }
  | { status: "noop"; revisionId: string }
  // Someone else changed the doc since baseRevisionId. Client: /api/fetch, merge3, retry.
  | { status: "stale" }
  // The edit can't be expressed (placeholder touched, conflict markers left, ...).
  | { status: "invalid"; error: string }
  | { status: "rate_limited"; retryAfterMs: number };

export type ClaudeMergeRequest = {
  sessionId: string;
  base: string;
  mine: string;
  theirs: string;
  withMarkers: string; // merge3 output containing conflict markers
};
export type ClaudeMergeResponse = { merged: string; conflictDir: string };

// Unanchored: Docs shows it in the comments panel, not attached to text (a Drive API limit).
export type CommentRequest = { sessionId: string; content: string; quote?: string };
export type CommentResponse = { commentId: string };

// A local markdown file kept in sync with a tab (src/server/mirror.ts). POST /api/mirror creates
// it or brings it up to date; GET /api/mirrors lists them.
export type MirrorState = "ok" | "conflict" | "error";
export type MirrorRequest = { url: string };
export type MirrorInfo = {
  path: string; // absolute path of the file
  docUrl: string;
  title: string;
  state: MirrorState;
  message: string; // why it isn't "ok"
};

export type AuthResponse = { authed: boolean; email: string | null; loginUrl: string };

export type ErrorResponse = { status: "error"; error: string };
