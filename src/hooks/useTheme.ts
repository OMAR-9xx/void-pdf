import { useCallback, useEffect, useState } from "react";
import type { ThemeMode } from "../state/types";

const THEME_STORAGE_KEY = "void-pdf-theme";
const THEME_ORDER: ThemeMode[] = ["dark", "light", "high-contrast"];

function readInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark" || saved === "high-contrast") {
      return saved;
    }
  } catch {
    // Ignore storage errors inside restricted contexts.
  }
  return "dark";
}

export function useTheme() {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage errors.
    }
  }, [theme]);

  const cycleTheme = useCallback(() => {
    setTheme((current) => THEME_ORDER[(THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length]);
  }, []);

  return { theme, setTheme, cycleTheme };
}
