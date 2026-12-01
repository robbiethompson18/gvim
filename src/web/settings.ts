// Per-browser editor settings, persisted in localStorage (which can throw or be empty).

export type Settings = { autosave: boolean; autosaveMs: number; pollMs: number; mono: boolean };

const KEY = "gvim.settings";
const DEFAULTS: Settings = { autosave: true, autosaveMs: 1000, pollMs: 5000, mono: false };

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULTS };
    const saved = JSON.parse(raw) as Partial<Settings>;
    return {
      autosave: typeof saved.autosave === "boolean" ? saved.autosave : DEFAULTS.autosave,
      autosaveMs: positive(saved.autosaveMs, DEFAULTS.autosaveMs),
      pollMs: positive(saved.pollMs, DEFAULTS.pollMs),
      mono: typeof saved.mono === "boolean" ? saved.mono : DEFAULTS.mono,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(settings: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // Private window or blocked storage: settings just won't persist.
  }
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}
