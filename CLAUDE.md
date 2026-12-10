# gvim

Edit Google Docs as markdown in a vim-mode editor styled like Docs. Local web app at
`http://docvim.localhost` (also `gvim.localhost`), opened from Chrome with the site-search
shortcut `@gvim <docs link>` → `http://docvim.localhost/open?url=%s`.

@~/.claude/personal-repo-rules.md

`AGENTS.md` at the repo root is a symlink to `CLAUDE.md` so Codex/other agents see the same
instructions. Do not replace it with a separate file.

## Layout

- `src/core/` — pure TS shared by server and browser: Docs JSON → blocks (`fromDocs.ts`),
  blocks ⇄ markdown (`markdown.ts`), diff → Docs `batchUpdate` requests (`plan.ts`), three-way
  merge (`merge.ts`), wire types (`api.ts`). `filemd.ts` (the file dialect) is server-only.
- `src/server/` — Node HTTP server on `127.0.0.1:7108`: OAuth, Docs/Drive REST, sessions,
  `claude -p` merges, file mirrors (`mirror.ts`). Runs `.ts` directly (Node 24 type stripping; no
  build step).
- `src/web/` — CodeMirror 6 + `@replit/codemirror-vim` editor, built by Vite into `dist/web`.
- `scripts/e2e.ts` — end-to-end check against a real scratch doc through the running server.
- `scripts/gdoc.ts` — pull a doc tab to a local markdown file (file dialect), push edits back
  (three-way merged), wait for changes, post (unanchored) comments, start a file mirror. Used by
  the global `/watch-gdoc` skill (`~/.claude/skills/watch-gdoc`).
- `scripts/e2e-mirror.ts` — end-to-end check of a file mirror against a real scratch doc.
- `deploy/com.robbie.gvim.plist` — launchd agent that keeps the server up.

## Commands

- `pnpm build` — build the editor into `dist/web` (the server serves it; rebuild after web changes).
- `pnpm start` — run the server in the foreground. Normally launchd runs it:
  `launchctl kickstart -k gui/$(id -u)/com.robbie.gvim` to restart after server changes; logs in
  `~/Library/Logs/gvim.log`.
- `node scripts/e2e.ts <scratch doc url>` — needs the server running and signed in. It
  overwrites the doc's first tab.
- `node scripts/e2e-mirror.ts <scratch doc url>` — same needs. Use a different scratch doc from
  `e2e.ts`: it leaves a footnote per run, and `e2e.ts` can't overwrite a doc that has footnotes.
- `pnpm test` — unit tests (`node --test`), no server needed.
- `pnpm check` before shipping (lint, types, tests).

## Runtime state (outside git)

- `~/.config/gvim/client_secret.json` — Google OAuth Desktop client (GCP project
  `gvim-docs-editor`, personal account, published "In production", unverified).
- macOS Keychain item `gvim-google` — refresh token.
- `~/.local/state/gvim/<docId>/<tabId>.notes.json` — local `// ` notes (never synced to Docs).
- `~/gdocs/*.md` — file mirrors: tabs as local markdown for VS Code, synced by the server.
  `~/.local/state/gvim/mirrors.json` and `<docId>/<tabId>.mirror.json` hold their state.
- `~/.local/state/gvim/sync.jsonl` — every save's batchUpdate requests and outcome, and every
  mirror event (`mirror-*`); read this first when a sync goes wrong. `~/.local/state/gvim/<docId>/<time>/` — Claude merge inputs and
  output.

## Rules

- Placeholders (`⟦…⟧`, `⟪…⟫`) are immutable in v1; the server rejects saves that change them.
- Every buffer line is one Docs paragraph. The dialect is in `docs/markdown-format.md`; keep
  `markdown.ts`, `src/web/decorations.ts` and that doc in sync.
- There are two markdown dialects. The line dialect (one line per Docs paragraph) is what the
  browser editor and `/api/*` speak and is lossless. The file dialect (blog-style, Prettier-safe)
  is lossy, so never convert a whole file back: go through `buildLens`/`applyFile`, which take
  only the edited paragraphs from the file.
- launchd runs the server from this checkout, and it loads the code at start. A half-finished
  server edit goes live on the next restart or crash.
- Docs API quota is ~60 writes/min/user. Autosave defaults to 1s, so continuous typing sits at
  the limit; the client backs off on `rate_limited`.

## Docs

- [Markdown dialect — read before touching markdown.ts or the editor's decorations](docs/markdown-format.md)
  — block prefixes, inline toggles, escapes, placeholders, what isn't represented
- [File mirrors and the file dialect — read before touching filemd.ts, format.ts, mirror.ts or gdoc.ts](docs/file-mirror.md)
  — what the mirrored file looks like, how an edit is translated, stale buffers, conflicts, testing
