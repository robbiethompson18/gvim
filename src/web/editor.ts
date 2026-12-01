// CodeMirror + vim setup: Docs-like look, Robbie's vimrc mappings, clipboard=unnamed, and the
// glue that makes vim's scrolling work when the window (not the editor) scrolls.
import { defaultKeymap, history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { type ChangeSpec, Transaction } from "@codemirror/state";
import { drawSelection, EditorView, keymap, panels } from "@codemirror/view";
import { CodeMirror, getCM, Vim, vim } from "@replit/codemirror-vim";
import diff from "fast-diff";
import { literalContext, smartenText, smartQuote } from "../core/typography.ts";
import { markdownExtensions } from "./decorations.ts";

export type ExHandlers = {
  write(): void;
  edit(force: boolean): void;
  quit(): void;
  autosave(arg: string): void;
  mono(on?: boolean): boolean; // `:set mono` sets it; a bare `:set mono?` reads it
  flash(message: string): void;
};

export type EditorOptions = {
  parent: HTMLElement;
  doc: string;
  panelContainer: HTMLElement; // where vim's `:` / `/` prompt renders
  insets: () => { top: number; bottom: number }; // fixed chrome covering the window
  ex: ExHandlers;
  onDocChanged: () => void;
  onModeChange: (mode: string) => void;
  onBlockedEdit: () => void;
};

export type Editor = {
  view: EditorView;
  text(): string;
  // Replace the buffer by dispatching only the changed ranges (cursor and history survive).
  // "remote": not undoable (undoing a collaborator's edit would push the revert back to Docs).
  // "undoable": a single undo step of its own.
  replace(text: string, mode: "remote" | "undoable"): void;
};

let exHandlers: ExHandlers | null = null;
let vimConfigured = false;

function configureVim(): void {
  if (vimConfigured) return;
  vimConfigured = true;

  // vimrc: nnoremap <Space> viw; map <PageUp> <C-u>; map <PageDown> <C-d>
  Vim.map("<Space>", "viw", "normal");
  for (const ctx of ["normal", "visual"]) {
    Vim.map("<PageUp>", "<C-u>", ctx);
    Vim.map("<PageDown>", "<C-d>", ctx);
  }
  // Wrapped paragraphs are one buffer line each, so move by screen line like `gj`/`gk`.
  for (const ctx of ["normal", "visual"]) {
    Vim.map("j", "gj", ctx);
    Vim.map("k", "gk", ctx);
  }
  // ignorecase/smartcase/incsearch: codemirror-vim's `/` already searches case-insensitively
  // unless the query has capitals, and highlights incrementally. There are no options for it.

  Vim.defineEx("write", "w", () => exHandlers?.write());
  Vim.defineEx("edit", "e", (_cm, params) => exHandlers?.edit(params.argString?.trim() === "!"));
  Vim.defineEx("quit", "q", () => exHandlers?.quit());
  Vim.defineEx("autosave", "autos", (_cm, params) => exHandlers?.autosave(params.argString ?? ""));
  // `:Fix` (or `:fix`): curly quotes and em dashes over the whole buffer, one undo step.
  const fix = (cm: CodeMirror) => {
    const view = (cm as unknown as { cm6: EditorView }).cm6;
    const before = view.state.doc.toString();
    const changes = minimalChanges(before, smartenText(before));
    if (changes.length > 0)
      view.dispatch({ changes, annotations: isolateHistory.of("full"), userEvent: "input.fix" });
    const fixed = changes.filter((c) => "insert" in c).length; // each fix is a delete + an insert
    exHandlers?.flash(fixed ? `fixed ${fixed} quotes/dashes` : "nothing to fix");
  };
  Vim.defineEx("Fix", "Fix", fix);
  Vim.defineEx("fix", "fix", fix);
  Vim.defineOption("mono", false, "boolean", [], (on) => exHandlers?.mono(on) ?? false);

  setupClipboard();
  patchWindowScrolling();
}

// set clipboard=unnamed: every write to the unnamed register also goes to the system clipboard,
// and an unnamed paste reads the system clipboard first (async, like codemirror-vim's own `"+p`).
function setupClipboard(): void {
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (!clipboard) return;
  const registers = Vim.getRegisterController();
  const unnamed = registers.unnamedRegister;
  const setText = unnamed.setText.bind(unnamed);
  unnamed.setText = (text, linewise, blockwise) => {
    setText(text, linewise, blockwise);
    if (text) clipboard.writeText(text).catch(() => {});
  };

  type PasteThis = {
    continuePaste(
      cm: unknown,
      args: unknown,
      vimState: unknown,
      text: string,
      register: typeof unnamed,
    ): void;
  };
  // Same as codemirror-vim's paste action (it calls actions with `this` = the actions table),
  // except the unnamed register is refreshed from the clipboard first.
  Vim.defineAction("paste", function (this: PasteThis, cm, args, vimState) {
    const name = args.registerName;
    if (name && name !== '"' && name !== "+") {
      const register = registers.getRegister(name);
      this.continuePaste(cm, args, vimState, register.toString(), register);
      return;
    }
    const finish = () => this.continuePaste(cm, args, vimState, unnamed.toString(), unnamed);
    clipboard
      .readText()
      .then((clip) => {
        // Text copied elsewhere: adopt it (linewise if it ends in a newline, as vim does).
        if (clip && clip !== unnamed.toString()) setText(clip, clip.endsWith("\n"));
        finish();
      })
      .catch(finish);
  } as Parameters<typeof Vim.defineAction>[1]);
}

let currentInsets: () => { top: number; bottom: number } = () => ({ top: 0, bottom: 0 });

// The page scrolls with the window, so `.cm-scroller` never scrolls and its scrollTop/
// clientHeight are meaningless. vim's <C-d>/<C-u>/zz/H/M/L read and set scroll position through
// these two adapter methods, in content-relative pixels; translate them to window scrolling.
function patchWindowScrolling(): void {
  const proto = CodeMirror.prototype;
  proto.getScrollInfo = function (this: CodeMirror) {
    const rect = this.cm6.contentDOM.getBoundingClientRect();
    const { top, bottom } = currentInsets();
    return {
      left: 0,
      top: top - rect.top,
      height: rect.height,
      width: rect.width,
      clientHeight: window.innerHeight - top - bottom,
      clientWidth: rect.width,
    };
  };
  proto.scrollTo = function (this: CodeMirror, _x?: number | null, y?: number | null) {
    if (y == null) return;
    const rect = this.cm6.contentDOM.getBoundingClientRect();
    const current = currentInsets().top - rect.top;
    window.scrollBy(0, y - current);
  };
}

// Typed ' " and -- become ‘’ “” —, as Docs' autocorrect does (src/core/typography.ts).
const smartTyping = EditorView.inputHandler.of((view, from, to, text) => {
  if (text !== "'" && text !== '"' && text !== "-") return false;
  const line = view.state.doc.lineAt(from);
  const before = view.state.doc.sliceString(line.from, from);
  if (literalContext(before)) return false;
  let insert: string;
  let start = from;
  if (text === "-") {
    if (!before.endsWith("-") || before.endsWith("--")) return false;
    insert = "—";
    start = from - 1;
  } else {
    insert = smartQuote(before[before.length - 1], text);
  }
  view.dispatch({
    changes: { from: start, to, insert },
    selection: { anchor: start + insert.length },
    userEvent: "input.type",
  });
  return true;
});

const docsTheme = EditorView.theme({
  "&": { backgroundColor: "transparent", color: "#000" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "Arial, Helvetica, sans-serif",
    lineHeight: "1.15",
    overflow: "visible",
  },
  ".cm-content": { fontSize: "14.667px", padding: "0", caretColor: "#000" },
  ".cm-line": { padding: "0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#000" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
    { backgroundColor: "#c6dafc" },
});

export function createEditor(opts: EditorOptions): Editor {
  configureVim();
  exHandlers = opts.ex;
  currentInsets = opts.insets;

  const view = new EditorView({
    parent: opts.parent,
    doc: opts.doc,
    extensions: [
      vim({ status: false }),
      history(),
      drawSelection(),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      EditorView.lineWrapping,
      smartTyping,
      docsTheme,
      markdownExtensions(opts.onBlockedEdit),
      panels({ bottomContainer: opts.panelContainer }),
      EditorView.scrollMargins.of(() => {
        const { top, bottom } = opts.insets();
        return { top: top + 8, bottom: bottom + 8 };
      }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) opts.onDocChanged();
        // gj/gk (our j/k) only re-measure their goal column after a different motion, and a
        // mouse click isn't a motion, so after a click k/j kept aiming at the old column.
        if (u.transactions.some((tr) => tr.isUserEvent("select.pointer"))) {
          const vimState = getCM(u.view)?.state.vim as { lastMotion: unknown } | undefined;
          if (vimState) vimState.lastMotion = null;
        }
      }),
    ],
  });

  // <C-f>/<C-b> page by view.dom.clientHeight, which is the whole document here. Make it the
  // visible window height instead (CodeMirror itself measures with getBoundingClientRect).
  Object.defineProperty(view.dom, "clientHeight", {
    get: () => {
      const { top, bottom } = opts.insets();
      return Math.max(100, window.innerHeight - top - bottom);
    },
  });

  const cm = getCM(view);
  cm?.on("vim-mode-change", (e: { mode: string; subMode?: string }) => {
    const sub = e.subMode === "linewise" ? " LINE" : e.subMode === "blockwise" ? " BLOCK" : "";
    opts.onModeChange(e.mode.toUpperCase() + sub);
  });

  return {
    view,
    text: () => view.state.doc.toString(),
    replace(text, mode) {
      const changes = minimalChanges(view.state.doc.toString(), text);
      if (changes.length === 0) return;
      view.dispatch({
        changes,
        filter: false,
        annotations:
          mode === "remote" ? Transaction.addToHistory.of(false) : isolateHistory.of("full"),
      });
    },
  };
}

function minimalChanges(from: string, to: string): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  let pos = 0;
  for (const [op, text] of diff(from, to)) {
    if (op === diff.EQUAL) {
      pos += text.length;
    } else if (op === diff.DELETE) {
      changes.push({ from: pos, to: pos + text.length });
      pos += text.length;
    } else {
      changes.push({ from: pos, insert: text });
    }
  }
  return changes;
}
