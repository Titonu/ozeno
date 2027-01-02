import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { GridDensity, ThemeMode } from "@ozeno/zenui";
import type { LayoutMode } from "./preferences";
import { Button } from "./ui/Button";
import { Choice } from "./ui/Choice";

const DENSITIES: Readonly<Record<GridDensity, string>> = { compact: "Compact", default: "Default", comfortable: "Comfortable" };
const THEMES: Readonly<Record<ThemeMode, string>> = { light: "Light", dark: "Dark" };
const LAYOUTS: Readonly<Record<LayoutMode, string>> = { side: "Menu at the side", top: "Menu at the top" };

interface AccountProps {
  readonly email: string;
  /** What the button says: the email beside the menu, the company's name in the top bar. */
  readonly label: string;
  /** The company choice, when the top bar has no room for it. */
  readonly company?: ReactNode;
  /** The resets of this person's password that others made. Not on the demo site, which has no passwords. */
  readonly resets?: ReactNode;
  /** Notifications on this device. Not where the install sends none. */
  readonly notifications?: ReactNode;
  readonly density: GridDensity;
  readonly theme: ThemeMode;
  readonly layout: LayoutMode;
  readonly onDensity: (next: GridDensity) => void;
  readonly onTheme: (next: ThemeMode) => void;
  readonly onLayout: (next: LayoutMode) => void;
  readonly onSignOut: () => void;
}

/**
 * What a person sets once: row height, theme and where the menu is, and the way out. It is a panel that floats
 * above its button beside the menu, and under it in the top bar. Inside the closed-menu bar the stylesheet shows
 * it in line, always open.
 */
export function Account({ email, label, company, resets, notifications, density, theme, layout, onDensity, onTheme, onLayout, onSignOut }: AccountProps) {
  const [open, setOpen] = useState(false);
  /** Where the panel is: just over its button, or just under it when the button is in the top half. */
  const [place, setPlace] = useState<{ readonly top?: number; readonly bottom?: number }>({});
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  // The panel follows its button: choosing a layout inside the open panel moves the button.
  useLayoutEffect(() => {
    const button = toggle.current?.getBoundingClientRect();
    if (open && button !== undefined) {
      setPlace(button.top < window.innerHeight / 2 ? { top: button.bottom + 6 } : { bottom: window.innerHeight - button.top + 6 });
    }
  }, [open, layout, label]);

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
        onClick={() => setOpen(!open)}
      >
        {label}
      </button>
      <div id="oz-account-panel" className={open ? "oz-account-panel is-open" : "oz-account-panel"} style={place}>
        <span className="oz-muted oz-account-email">{email}</span>
        {company !== undefined && (
          <div className="oz-pref">
            <span aria-hidden="true">Company</span>
            {company}
          </div>
        )}
        <div className="oz-pref">
          <span aria-hidden="true">Row height</span>
          <Choice label="Row height" options={DENSITIES} value={density} onChange={onDensity} />
        </div>
        <div className="oz-pref">
          <span aria-hidden="true">Theme</span>
          <Choice label="Theme" options={THEMES} value={theme} onChange={onTheme} />
        </div>
        <div className="oz-pref">
          <span aria-hidden="true">Layout</span>
          <Choice label="Layout" options={LAYOUTS} value={layout} onChange={onLayout} />
        </div>
        {notifications}
        {resets}
        <div>
          <Button onClick={onSignOut}>Sign out</Button>
        </div>
        <small className="oz-muted">Open source, AGPLv3</small>
      </div>
    </div>
  );
}
