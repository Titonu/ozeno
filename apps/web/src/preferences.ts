import { useState } from "react";

/** One of the settings `public/preferences.js` has put on the page before React starts. */
export function usePreference<T extends string>(name: "theme" | "density"): readonly [T, (next: T) => void] {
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
