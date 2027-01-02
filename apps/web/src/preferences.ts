import { useState, useSyncExternalStore } from "react";

/** Where the menu is: beside the page, or in a bar above it. */
export type LayoutMode = "side" | "top";

/** The width from which the top layout shows its pages in a row. The stylesheet uses the same number. */
export const TOP_BAR_FROM = 1280;

/** True only where the top bar is a row of pages. Narrower, both layouts are the same closed-menu bar. */
export const inTopBar = (layout: LayoutMode, wide: boolean): boolean => layout === "top" && wide;

/** Whether the window is at least `TOP_BAR_FROM` wide, kept up to date. */
export function useWide(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const query = window.matchMedia(`(min-width: ${TOP_BAR_FROM}px)`);
      query.addEventListener("change", changed);
      return () => query.removeEventListener("change", changed);
    },
    () => window.matchMedia(`(min-width: ${TOP_BAR_FROM}px)`).matches,
    () => false,
  );
}

/** One of the settings `public/preferences.js` has put on the page before React starts. */
export function usePreference<T extends string>(name: "theme" | "density" | "layout"): readonly [T, (next: T) => void] {
  const [value, setValue] = useState(() => document.documentElement.dataset[name] as T);
  const choose = (next: T) => {
    document.documentElement.dataset[name] = next;
    setValue(next);
    try {
      localStorage.setItem(`oz-${name}`, next);
    } catch {
      // Storage is blocked: the choice lasts until the page is reloaded.
    }
  };
  return [value, choose];
}
