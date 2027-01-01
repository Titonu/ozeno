import type { ButtonHTMLAttributes } from "react";

/** `main` is the one action that moves a form or page forward. `danger` takes something away. */
export function Button({ kind = "plain", type = "button", ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { readonly kind?: "main" | "plain" | "danger" }) {
  return <button {...rest} type={type} className={`oz-btn oz-btn--${kind}`} />;
}
