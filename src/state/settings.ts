import type { FitMode } from "./types";

export type DefaultZoomPref = "fitWidth" | "fitPage" | "100%";

export interface AppSettings {
  defaultZoom: DefaultZoomPref;
  showThumbnailsOnOpen: boolean;
}

export const SETTINGS_STORAGE_KEY = "void-pdf-settings";

export const DEFAULT_SETTINGS: AppSettings = {
  defaultZoom: "fitWidth",
  showThumbnailsOnOpen: false,
};

export function readSettings(): AppSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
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
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function writeSettings(settings: AppSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage errors inside restricted contexts.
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
