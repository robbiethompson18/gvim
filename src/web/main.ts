// Entry point: auth check, open the doc named by ?url=, then build the Docs-like chrome around
// the editor and wire it to the sync engine.
import type {
  AuthResponse,
  MirrorInfo,
  MirrorRequest,
  OpenRequest,
  OpenResponse,
} from "../core/api.ts";
import { apiGet, apiPost, errorText } from "./client.ts";
import { createEditor } from "./editor.ts";
import { loadSettings, type Settings, saveSettings } from "./settings.ts";
import { type Banner, type PillKind, Sync } from "./sync.ts";

const app = document.getElementById("app") as HTMLElement;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function centered(...children: (Node | string)[]): void {
  app.replaceChildren(el("div", { className: "center-screen" }, [el("div", {}, children)]));
}

async function main(): Promise<void> {
  let auth: AuthResponse;
  try {
    auth = await apiGet<AuthResponse>("/api/auth");
  } catch (e) {
    centered(el("p", { className: "error" }, [`Can't reach the gvim server: ${errorText(e)}`]));
    return;
  }
  if (!auth.authed) {
    centered(el("a", { className: "signin", href: auth.loginUrl }, ["Sign in with Google"]));
    return;
  }

  const url = new URLSearchParams(location.search).get("url");
  if (!url) {
    showOpenForm();
    return;
  }

  let open: OpenResponse;
  try {
    const body: OpenRequest = { url };
    open = await apiPost<OpenResponse>("/api/open", body);
  } catch (e) {
    centered(el("p", { className: "error" }, [`Couldn't open the doc: ${errorText(e)}`]));
    return;
  }
  mountEditor(open);
}

function openUrl(docsUrl: string): string {
  return `/open?url=${encodeURIComponent(docsUrl)}`;
}

function showOpenForm(): void {
  const input = el("input", {
    type: "url",
    placeholder: "https://docs.google.com/document/d/…",
    className: "open-input",
  });
  const form = el("form", { className: "open-form" }, [
    el("p", {}, ["Paste a Google Docs link to edit it in gvim."]),
    input,
    el("button", { type: "submit", className: "open-btn" }, ["Open"]),
  ]);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (input.value.trim()) location.href = openUrl(input.value.trim());
  });
  centered(form);
  input.focus();
}

function mountEditor(open: OpenResponse): void {
  document.title = `${open.docTitle} · gvim`;
  const settings = loadSettings();
  document.body.classList.toggle("mono", settings.mono);

  // ---- chrome ----
  const pill = el("span", { className: "pill" });
  const gear = el("button", { className: "gear", title: "Settings", type: "button" }, ["⚙"]);
  const titles = el("div", { className: "titles" }, [
    el(
      "a",
      {
        className: "doc-title",
        href: open.docUrl,
        target: "_blank",
        rel: "noopener",
        title: "Open in Google Docs",
      },
      [open.docTitle],
    ),
  ]);
  if (open.tabs.length > 1) {
    const picker = el("select", { className: "tab-picker", title: "Switch tab" });
    for (const tab of open.tabs) {
      picker.append(
        el("option", {
          value: tab.tabId,
          selected: tab.tabId === open.tabId,
          textContent: `${"  ".repeat(tab.depth)}${tab.title}`,
        }),
      );
    }
    picker.addEventListener("change", () => {
      const docsUrl = `https://docs.google.com/document/d/${open.docId}/edit?tab=${picker.value}`;
      location.href = openUrl(docsUrl);
    });
    titles.append(picker);
  } else {
    titles.append(el("span", { className: "tab-title" }, [open.tabTitle]));
  }
  // This tab as a local markdown file (src/server/mirror.ts); the link opens it in VS Code.
  const mirrorLink = el("a", {
    className: "mirror-path",
    hidden: true,
    title: "Open the markdown mirror of this tab in VS Code",
  });
  const topbar = el("div", { className: "topbar" }, [
    el("div", { className: "logo", title: "gvim" }, ["▤"]),
    titles,
    el("div", { className: "spacer" }),
    mirrorLink,
    pill,
    gear,
  ]);
  const banner = el("div", { className: "banner", hidden: true });
  const header = el("header", { className: "header" }, [topbar, banner]);

  const pageEl = el("div", { className: "page" });
  const pageWrap = el("main", { className: "page-wrap" }, [pageEl]);

  const modeEl = el("span", { className: "mode" }, ["NORMAL"]);
  const panelEl = el("div", { className: "vim-panels" });
  const flashEl = el("span", { className: "flash" });
  const statusbar = el("footer", { className: "statusbar" }, [modeEl, panelEl, flashEl]);

  app.replaceChildren(header, pageWrap, statusbar);

  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  const flash = (message: string) => {
    flashEl.textContent = message;
    if (flashTimer !== null) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashEl.textContent = "";
    }, 4000);
  };

  const mirrorRequest: MirrorRequest = { url: open.docUrl };
  apiPost<MirrorInfo>("/api/mirror", mirrorRequest)
    .then((mirror) => {
      mirrorLink.href = `vscode://file${encodeURI(mirror.path)}`;
      mirrorLink.textContent = mirror.path;
      mirrorLink.hidden = false;
    })
    .catch((e: unknown) => flash(`No file mirror: ${errorText(e)}`));

  // ---- editor + sync ----
  let sync: Sync | null = null;
  const editor = createEditor({
    parent: pageEl,
    doc: open.markdown,
    panelContainer: panelEl,
    insets: () => ({
      top: header.getBoundingClientRect().bottom,
      bottom: statusbar.getBoundingClientRect().height,
    }),
    onDocChanged: () => sync?.onBufferChanged(),
    onModeChange: (mode) => {
      modeEl.textContent = mode;
      modeEl.dataset.mode = mode.split(" ")[0]?.toLowerCase() ?? "";
    },
    onBlockedEdit: () => flash("placeholders are read-only in v1"),
    ex: {
      write: () => void sync?.save(true),
      edit: (force) => void sync?.reload(force),
      quit: () => window.close(),
      autosave: (arg) => setAutosave(arg),
      flash: (message) => flash(message),
      mono: (on) => {
        if (on !== undefined && on !== settings.mono) {
          settings.mono = on;
          document.body.classList.toggle("mono", on);
          applySettings();
        }
        return settings.mono;
      },
    },
  });

  sync = new Sync(
    open,
    editor,
    {
      pill: (kind: PillKind, text: string) => {
        pill.textContent = text;
        pill.title = text;
        pill.dataset.kind = kind;
      },
      banner: (state) => renderBanner(banner, state, sync),
      flash,
    },
    settings,
  );
  const s = sync;

  const applySettings = () => {
    saveSettings(settings);
    s.settingsChanged();
  };

  function setAutosave(arg: string): void {
    const value = arg.trim();
    if (value === "on") settings.autosave = true;
    else if (value === "off") settings.autosave = false;
    else if (/^\d+$/.test(value) && Number(value) > 0) {
      settings.autosave = true;
      settings.autosaveMs = Number(value);
    } else if (value !== "") {
      flash("Usage: :autosave on|off|<ms>");
      return;
    }
    if (value !== "") applySettings();
    flash(settings.autosave ? `autosave on, every ${settings.autosaveMs}ms` : "autosave off");
  }

  setupSettingsPopover(gear, topbar, settings, applySettings);

  // ---- global keys and lifecycle ----
  document.addEventListener(
    "keydown",
    (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopPropagation();
        void s.save(true);
      }
    },
    true,
  );
  window.addEventListener("focus", () => void s.poll());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void s.poll();
  });
  window.addEventListener("beforeunload", (e) => {
    if (s.dirty()) e.preventDefault();
  });

  s.startPolling();
  editor.view.focus();
}

function renderBanner(node: HTMLElement, state: Banner | null, sync: Sync | null): void {
  if (!state) {
    node.hidden = true;
    node.replaceChildren();
    return;
  }
  node.hidden = false;
  node.dataset.kind = state.kind;
  const button = (label: string, onClick: () => void, disabled = false) => {
    const b = el("button", { type: "button", className: "banner-btn", disabled }, [label]);
    b.addEventListener("click", onClick);
    return b;
  };
  if (state.kind === "conflict") {
    node.replaceChildren(
      el("span", { className: "banner-text" }, [
        `Conflict with a remote edit by ${state.who}. Resolve the marked hunks (or `,
        el("code", {}, [":w"]),
        " will refuse), or",
      ]),
      state.busy
        ? el("span", { className: "spinner-wrap" }, [
            el("span", { className: "spinner" }),
            "Claude is merging…",
          ])
        : button("Merge with Claude", () => void sync?.mergeWithClaude()),
      button("Keep mine", () => sync?.keepMine(), state.busy),
      button("Take theirs", () => sync?.takeTheirs(), state.busy),
    );
  } else if (state.kind === "claude") {
    node.replaceChildren(
      el("span", { className: "banner-text" }, [
        `Claude merged it (files in ${state.conflictDir}). Review, then `,
        el("code", {}, [":w"]),
        " to save; ",
        el("code", {}, ["u"]),
        " to undo.",
      ]),
    );
  } else {
    node.replaceChildren(
      el("span", { className: "banner-text" }, [
        "Conflict markers present. Delete them to resolve; ",
        el("code", {}, [":w"]),
        " refuses until then.",
      ]),
    );
  }
}

function setupSettingsPopover(
  gear: HTMLButtonElement,
  anchor: HTMLElement,
  settings: Settings,
  onChange: () => void,
): void {
  const autosave = el("input", { type: "checkbox" });
  const autosaveMs = el("input", { type: "number", min: "100", step: "100" });
  const pollMs = el("input", { type: "number", min: "1000", step: "500" });
  const row = (label: string, input: HTMLInputElement) =>
    el("label", { className: "setting" }, [el("span", {}, [label]), input]);
  const popover = el("div", { className: "settings", hidden: true }, [
    el("div", { className: "settings-title" }, ["Settings"]),
    row("Autosave", autosave),
    row("Autosave interval (ms)", autosaveMs),
    row("Poll interval (ms)", pollMs),
  ]);
  anchor.append(popover);

  const sync = () => {
    autosave.checked = settings.autosave;
    autosaveMs.value = String(settings.autosaveMs);
    pollMs.value = String(settings.pollMs);
    autosaveMs.disabled = !settings.autosave;
  };
  gear.addEventListener("click", (e) => {
    e.stopPropagation();
    sync();
    popover.hidden = !popover.hidden;
  });
  document.addEventListener("mousedown", (e) => {
    if (!popover.hidden && !popover.contains(e.target as Node) && e.target !== gear) {
      popover.hidden = true;
    }
  });
  popover.addEventListener("keydown", (e) => {
    if (e.key === "Escape") popover.hidden = true;
  });
  autosave.addEventListener("change", () => {
    settings.autosave = autosave.checked;
    sync();
    onChange();
  });
  const numeric = (input: HTMLInputElement, min: number, key: "autosaveMs" | "pollMs") => {
    input.addEventListener("change", () => {
      const value = Number(input.value);
      if (Number.isFinite(value) && value >= min) {
        settings[key] = Math.round(value);
        onChange();
      }
      sync();
    });
  };
  numeric(autosaveMs, 100, "autosaveMs");
  numeric(pollMs, 1000, "pollMs");
}

void main();
