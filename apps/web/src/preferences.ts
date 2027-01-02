import { useState, useSyncExternalStore } from "react";

/** Where the menu is: beside the page, or in a bar above it. */
export type LayoutMode = "side" | "top";

/** The width from which the top layout shows its pages in a row. The stylesheet uses the same number. */
export const TOP_BAR_FROM = 1280;

/** True only where the top bar is a row of pages. Narrower, both layouts are the same closed-menu bar. */
export const inTopBar = (layout: LayoutMode, wide: boolean): boolean => layout === "top" && wide;

/** Below this width and at it, the page is laid out for a phone. The stylesheet uses the same number. */
export const PHONE_UP_TO = 900;

function useMedia(condition: string): boolean {
  return useSyncExternalStore(
    (changed) => {
      const query = window.matchMedia(condition);
      query.addEventListener("change", changed);
      return () => query.removeEventListener("change", changed);
    },
    () => window.matchMedia(condition).matches,
    () => false,
  );
}

/** Whether the window is at least `TOP_BAR_FROM` wide, kept up to date. */
export function useWide(): boolean {
  return useMedia(`(min-width: ${TOP_BAR_FROM}px)`);
}

const PHONE = `(max-width: ${PHONE_UP_TO}px)`;

/** Whether the window has the phone layout right now. */
export const isPhone = (): boolean => window.matchMedia(PHONE).matches;

/** Whether the window has the phone layout, kept up to date. */
export function usePhone(): boolean {
  return useMedia(PHONE);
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

/**
 * Tells the browser the colour of the page's surface in the theme on screen, for the bars around an
 * installed app. It is read from the token, so it can never be Jade or Indigo (specs/phone.spec.md §5).
 */
export function syncThemeColour(): void {
  const surface = getComputedStyle(document.documentElement).getPropertyValue("--oz-surface").trim();
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta !== null && surface !== "") {
    meta.setAttribute("content", surface);
  }
}
