import type { ButtonHTMLAttributes } from "react";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /**
   * `main` sends a form or confirms a decision: at most one in view, and never a button that only opens a form.
   * `plain` opens a form from a heading, or is the second button of a form. `link` acts on one row of a table.
   * `danger` takes something away.
   */
  readonly kind?: "main" | "plain" | "link" | "danger";
  /** A `link` that takes something away, and asks before it does. */
  readonly stop?: boolean;
}

export function Button({ kind = "plain", stop = false, type = "button", ...rest }: ButtonProps) {
  const look = kind === "link" ? (stop ? "oz-act oz-act--stop" : "oz-act") : `oz-btn oz-btn--${kind}`;
  return <button {...rest} type={type} className={look} />;
}
