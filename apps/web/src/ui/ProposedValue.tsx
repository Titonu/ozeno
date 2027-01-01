import type { ReactNode } from "react";

/** A value an agent suggests, before anyone has approved it. */
export function ProposedValue({ children }: { readonly children: ReactNode }) {
  return (
    <span className="oz-proposed">
      <span className="oz-sr">Proposed </span>
      {children}
    </span>
  );
}
