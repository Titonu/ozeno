import { useEffect, useRef, useState } from "react";
import type { GridDensity, ThemeMode } from "@ozeno/zenui";
import { Button } from "./ui/Button";
import { Choice } from "./ui/Choice";

const DENSITIES: Readonly<Record<GridDensity, string>> = { compact: "Compact", default: "Default", comfortable: "Comfortable" };
const THEMES: Readonly<Record<ThemeMode, string>> = { light: "Light", dark: "Dark" };

interface AccountProps {
  readonly email: string;
  readonly density: GridDensity;
  readonly theme: ThemeMode;
  readonly onDensity: (next: GridDensity) => void;
  readonly onTheme: (next: ThemeMode) => void;
  readonly onSignOut: () => void;
}

/**
 * What a person sets once: row height and theme, and the way out. Beside the menu it is a panel that floats
 * above the button with the email. Inside the small-screen menu the stylesheet shows it in line, always open.
 */
export function Account({ email, density, theme, onDensity, onTheme, onSignOut }: AccountProps) {
  const [open, setOpen] = useState(false);
  /** How far above the window's bottom edge the panel ends: just over its button. */
  const [bottom, setBottom] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || root.current?.contains(event.target) === true) {
        return;
      }
      setOpen(false);
      // Focus goes back to the button, unless the click chose another control. The browser moves focus first.
      if (event.target.closest("button, a, input, select, textarea, [tabindex]") === null) {
        setTimeout(() => toggle.current?.focus());
      }
    };
    // Escape closes the panel wherever the focus is.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        toggle.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={root} className="oz-account">
      <button
        ref={toggle}
        type="button"
        className="oz-btn oz-btn--plain oz-account-toggle"
        aria-expanded={open}
        aria-controls="oz-account-panel"
        onClick={(event) => {
          setBottom(window.innerHeight - event.currentTarget.getBoundingClientRect().top + 6);
          setOpen(!open);
        }}
      >
        {email}
      </button>
      <div id="oz-account-panel" className={open ? "oz-account-panel is-open" : "oz-account-panel"} style={{ bottom }}>
        <span className="oz-muted oz-account-email">{email}</span>
        <div className="oz-pref">
          <span aria-hidden="true">Row height</span>
          <Choice label="Row height" options={DENSITIES} value={density} onChange={onDensity} />
        </div>
        <div className="oz-pref">
          <span aria-hidden="true">Theme</span>
          <Choice label="Theme" options={THEMES} value={theme} onChange={onTheme} />
        </div>
        <div>
          <Button onClick={onSignOut}>Sign out</Button>
        </div>
        <small className="oz-muted">Open source, AGPLv3</small>
      </div>
    </div>
  );
}
