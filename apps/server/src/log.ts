import { sqlstateOf } from "@ozeno/kernel/db";

/** Receives one line of JSON at a time. */
export type Log = (line: string) => void;

const MAX_CAUSES = 5;
const STACK_FRAME = /^\s+at /;

/**
 * Error names and stack frames only. Messages are left out on purpose: Drizzle puts the query's
 * parameters in them, and PostgreSQL puts row values in its message and detail.
 */
function describe(error: unknown): { readonly errors: readonly string[]; readonly stack: string } {
  const errors: string[] = [];
  let stack = "";
  let current = error;
  for (let depth = 0; depth < MAX_CAUSES && current instanceof Error; depth++) {
    errors.push(current.name);
    if (stack === "") {
      // The message opens the stack text and may itself contain lines that look like frames.
      const text = current.stack ?? "";
      const at = text.indexOf(current.message);
      const frames = at === -1 ? "" : text.slice(at + current.message.length);
      stack = frames.split("\n").filter((line) => STACK_FRAME.test(line)).map((line) => line.trim()).join(" | ");
    }
    current = current.cause;
  }
  return { errors: errors.length === 0 ? [typeof error] : errors, stack };
}

export function logFailure(log: Log, fields: Readonly<Record<string, string>>, error: unknown): void {
  const { errors, stack } = describe(error);
  log(JSON.stringify({ time: new Date().toISOString(), ...fields, errors, sqlstate: sqlstateOf(error) ?? null, stack }));
}
