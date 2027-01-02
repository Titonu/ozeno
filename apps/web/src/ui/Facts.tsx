import type { ReactNode } from "react";

/** A record's few facts, each with its name. One without a value is left out. */
export function Facts({ facts }: { readonly facts: readonly (readonly [name: string, value: ReactNode | undefined])[] }) {
  return (
    <dl className="oz-facts tabular-nums">
      {facts.map(([name, value]) =>
        value === undefined ? null : (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ),
      )}
    </dl>
  );
}
