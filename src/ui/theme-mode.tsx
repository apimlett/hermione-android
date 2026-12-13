import { createContext, useContext } from "react";
import type { ThemeMode } from "./theme";

// The active palette lives in mutable tokens (`colors`, `type`) that components read while rendering.
// When the theme changes, every mounted component that reads them must re-render, without remounting
// the navigation stack (which would discard unsaved form fields). Context reaches consumers even
// through memoized parents, so screens and memoized components call useThemeMode().
export const ThemeModeContext = createContext<ThemeMode>("light");

/** Re-renders the caller when the theme changes; returns the active mode. */
export const useThemeMode = () => useContext(ThemeModeContext);
