import type { FitMode } from "./types";

export type DefaultZoomPref = "fitWidth" | "fitPage" | "100%";

export interface FileViewState {
  pageIndex: number;
  scrollRatio: number;
  zoomMode: FitMode;
  zoomPercent: number;
  updatedAt: number;
}

export interface AppSettings {
  defaultZoom: DefaultZoomPref;
  showThumbnailsOnOpen: boolean;
  restoreSession: boolean;
}

export const SETTINGS_STORAGE_KEY = "void-pdf-settings";
export const RECENT_FILES_STORAGE_KEY = "void-pdf-recent-files";
export const SESSION_STORAGE_KEY = "void-pdf-session";
export const FILE_POSITIONS_STORAGE_KEY = "void-pdf-file-positions";
export const LAST_CUSTOM_COLOR_STORAGE_KEY = "void-pdf-last-custom-color";

export const MAX_RECENT_FILES = 8;
export const MAX_FILE_POSITIONS = 50;

export const DEFAULT_SETTINGS: AppSettings = {
  defaultZoom: "fitWidth",
  showThumbnailsOnOpen: false,
  restoreSession: false,
};

function safeGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors inside restricted contexts.
  }
}

export function normalizeCanonicalPath(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

export function readSettings(): AppSettings {
  try {
    const raw = safeGet(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    const defaultZoom: DefaultZoomPref =
      parsed.defaultZoom === "fitWidth" ||
      parsed.defaultZoom === "fitPage" ||
      parsed.defaultZoom === "100%"
        ? parsed.defaultZoom
        : DEFAULT_SETTINGS.defaultZoom;
    return {
      defaultZoom,
      showThumbnailsOnOpen: Boolean(parsed.showThumbnailsOnOpen),
      restoreSession: Boolean(parsed.restoreSession),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function writeSettings(settings: AppSettings): void {
  safeSet(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}

/** Last color chosen via the native color picker (`#rrggbb`), or null when unset/invalid. */
export function readLastCustomColor(): string | null {
  const raw = safeGet(LAST_CUSTOM_COLOR_STORAGE_KEY);
  if (!raw) return null;
  return /^#[0-9a-f]{6}$/i.test(raw) ? raw : null;
}

export function writeLastCustomColor(hex: string): void {
  if (/^#[0-9a-f]{6}$/i.test(hex)) {
    safeSet(LAST_CUSTOM_COLOR_STORAGE_KEY, hex);
  }
}

export function zoomPrefToInitial(pref: DefaultZoomPref): { fitMode: FitMode; zoom: number } {
  switch (pref) {
    case "fitPage":
      return { fitMode: "fitPage", zoom: 1.0 };
    case "100%":
      return { fitMode: "custom", zoom: 1.0 };
    case "fitWidth":
      return { fitMode: "fitWidth", zoom: 1.0 };
  }
}

/** Pure LRU update helper for recent files (deduplicated, newest first, max 8). */
export function pushRecentFile(current: string[], path: string): string[] {
  const trimmed = path.trim();
  if (!trimmed || trimmed.startsWith("demo://")) return current;
  const key = normalizeCanonicalPath(trimmed);
  const filtered = current.filter((item) => normalizeCanonicalPath(item) !== key);
  return [trimmed, ...filtered].slice(0, MAX_RECENT_FILES);
}

export function removeRecentFile(current: string[], path: string): string[] {
  const key = normalizeCanonicalPath(path);
  return current.filter((item) => normalizeCanonicalPath(item) !== key);
}

export function readRecentFiles(): string[] {
  try {
    const raw = safeGet(RECENT_FILES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((p): p is string => typeof p === "string").slice(0, MAX_RECENT_FILES)
      : [];
  } catch {
    return [];
  }
}

export function writeRecentFiles(files: string[]): void {
  safeSet(RECENT_FILES_STORAGE_KEY, JSON.stringify(files.slice(0, MAX_RECENT_FILES)));
}

export interface SavedSession {
  paths: string[];
  activeIndex: number;
}

export function readSavedSession(): SavedSession {
  try {
    const raw = safeGet(SESSION_STORAGE_KEY);
    if (!raw) return { paths: [], activeIndex: 0 };
    const parsed = JSON.parse(raw) as Partial<SavedSession>;
    const paths = Array.isArray(parsed.paths)
      ? parsed.paths.filter((p): p is string => typeof p === "string" && !p.startsWith("demo://"))
      : [];
    const activeIndex =
      typeof parsed.activeIndex === "number" && Number.isFinite(parsed.activeIndex)
        ? Math.max(0, Math.min(Math.max(0, paths.length - 1), Math.floor(parsed.activeIndex)))
        : 0;
    return { paths, activeIndex };
  } catch {
    return { paths: [], activeIndex: 0 };
  }
}

export function writeSavedSession(paths: string[], activeIndex: number): void {
  const realPaths = paths.filter((p) => p && !p.startsWith("demo://"));
  safeSet(
    SESSION_STORAGE_KEY,
    JSON.stringify({ paths: realPaths, activeIndex: Math.max(0, activeIndex) }),
  );
}

/** Chooses which restored tab to activate after startup opens finish (or -1 if none opened). */
export function pickRestoredActiveIndex(
  openedPaths: string[],
  targetPath: string,
  fallbackIndex: number,
): number {
  if (openedPaths.length === 0) return -1;
  const normalizedTarget = normalizeCanonicalPath(targetPath);
  const byPath = openedPaths.findIndex((p) => normalizeCanonicalPath(p) === normalizedTarget);
  if (byPath >= 0) return byPath;
  const fallback = Number.isFinite(fallbackIndex) ? Math.floor(fallbackIndex) : 0;
  return Math.max(0, Math.min(fallback, openedPaths.length - 1));
}

/** Pure bounded LRU updater for per-file remembered scroll position & zoom. */
export function upsertFileViewState(
  map: Record<string, FileViewState>,
  path: string,
  state: Omit<FileViewState, "updatedAt">,
  now = Date.now(),
): Record<string, FileViewState> {
  if (!path || path.startsWith("demo://")) return map;
  const key = normalizeCanonicalPath(path);
  const next: Record<string, FileViewState> = {
    ...map,
    [key]: { ...state, updatedAt: now },
  };
  const keys = Object.keys(next);
  if (keys.length <= MAX_FILE_POSITIONS) return next;
  keys.sort((a, b) => (next[b]?.updatedAt ?? 0) - (next[a]?.updatedAt ?? 0));
  const pruned: Record<string, FileViewState> = {};
  for (const k of keys.slice(0, MAX_FILE_POSITIONS)) {
    pruned[k] = next[k];
  }
  return pruned;
}

export function readFileViewStates(): Record<string, FileViewState> {
  try {
    const raw = safeGet(FILE_POSITIONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, FileViewState>) : {};
  } catch {
    return {};
  }
}

export function writeFileViewStates(map: Record<string, FileViewState>): void {
  safeSet(FILE_POSITIONS_STORAGE_KEY, JSON.stringify(map));
}

export function getFileViewState(
  map: Record<string, FileViewState>,
  path: string,
): FileViewState | null {
  if (!path || path.startsWith("demo://")) return null;
  return map[normalizeCanonicalPath(path)] ?? null;
}
