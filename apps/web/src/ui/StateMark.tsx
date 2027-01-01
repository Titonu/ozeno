import type { ReactNode } from "react";

export type State = "proposed" | "posted" | "attention" | "stopped";

const WORDS: Readonly<Record<State, string>> = {
  proposed: "Proposed",
  posted: "Posted",
  attention: "Needs a look",
  stopped: "Stopped",
};

/** Half of the Ozeno mark. The other half is the same shape turned around. */
const HALF_MARK =
  "M -80.73 -53.00 A 2.20 2.20 0 0 1 -82.55 -56.44 A 100.00 100.00 0 0 1 97.24 23.31 A 2.20 2.20 0 0 1 95.11 25.00 L 9.28 25.00 A 6.00 6.00 0 0 1 5.04 14.76 L 48.90 -29.10 A 14.00 14.00 0 0 0 39.00 -53.00 Z";

/** The shape alone. Each state has its own, so it can be told apart without colour. */
export function StateShape({ state }: { readonly state: State }) {
  switch (state) {
    case "proposed":
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeDasharray="3 2.18" />
        </svg>
      );
    case "posted":
      return (
        <svg viewBox="-104 -104 208 208" aria-hidden="true" fill="currentColor">
          <path d={HALF_MARK} />
          <path d={HALF_MARK} transform="rotate(180)" />
        </svg>
      );
    case "attention":
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 1.8 15 14.2H1Z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
          <path d="M8 6.2v3.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          <circle cx="8" cy="12" r="1" fill="currentColor" />
        </svg>
      );
    case "stopped":
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="1.6" y="1.6" width="12.8" height="12.8" rx="2" fill="none" stroke="currentColor" strokeWidth="1.7" />
          <path d="M5.2 5.2l5.6 5.6M10.8 5.2l-5.6 5.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
  }
}

/** A shape and a word. `children` replaces the word; `compact` keeps it for screen readers only. */
export function StateMark({ state, compact = false, children }: { readonly state: State; readonly compact?: boolean; readonly children?: ReactNode }) {
  return (
    <span className={`oz-state oz-state--${state}`}>
      <StateShape state={state} />
      <span className={compact ? "oz-sr" : undefined}>{children ?? WORDS[state]}</span>
    </span>
  );
}
