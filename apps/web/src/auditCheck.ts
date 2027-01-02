/**
 * "Check the log" (specs/page-loading.spec.md §4). It takes its read as an input, so tests run it without a browser.
 * The loader drops late answers, and a result counts only for the version it was asked at.
 */
import type { AuditCheckDto } from "./api";
import { createLoader, type Loaded } from "./loading";

export type AuditCheck =
  | { readonly status: "unchecked" }
  | { readonly status: "checking" }
  /** `at` is when the answer came. */
  | { readonly status: "answered"; readonly result: AuditCheckDto; readonly at: Date }
  | { readonly status: "failed"; readonly error: unknown };

export interface HeldCheck {
  /** The count of saves when the check was asked for. */
  readonly version: number;
  readonly check: AuditCheck;
}

type Answer = Pick<Extract<AuditCheck, { status: "answered" }>, "result" | "at">;

function checkOf(loaded: Loaded<Answer>): AuditCheck {
  if (loaded.status === "failed") return { status: "failed", error: loaded.error };
  // While it is checked again, the earlier result is not shown.
  if (loaded.status === "loading" || loaded.reloading) return { status: "checking" };
  return { status: "answered", ...loaded.value };
}

export function createAuditCheck(
  read: () => Promise<AuditCheckDto>,
  onChange: (held: HeldCheck) => void,
  now: () => Date = () => new Date(),
): { readonly run: (version: number) => void; readonly dispose: () => void } {
  let asked = 0;
  const loader = createLoader(
    async () => ({ result: await read(), at: now() }),
    (loaded) => onChange({ version: asked, check: checkOf(loaded) }),
  );
  return {
    run(version) {
      asked = version;
      loader.load();
    },
    dispose: loader.dispose,
  };
}

/** What to show now. After a save the log has grown, so an earlier result says nothing about it. */
export const checkAt = (held: HeldCheck | null, version: number): AuditCheck => (held?.version === version ? held.check : { status: "unchecked" });
