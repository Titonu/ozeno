import { PermissionDeniedError } from "@ozeno/kernel";
import { assertPermitted, ROLE_PERMISSIONS, runCommand, type AuthorizedContext, type OzenoDb } from "@ozeno/kernel/db";
import { COMMANDS } from "../actions.js";
import { READS } from "../reads.js";
import { CAST, type CastIds, type CastKey } from "./cast.js";

/** Looks something up as the person taking the step, through a registered read. */
export type Read = (name: string, input?: Record<string, unknown>) => Promise<unknown>;

/**
 * One thing a cast member does: a registered action with the input a person would send
 * (specs/demo-company.spec.md §3). An input that needs an id the system assigned looks it up first.
 */
export interface Step {
  /** The day it happens. Steps run in date order, and in the order given within a day. */
  readonly date: string;
  readonly as: CastKey;
  readonly action: string;
  readonly input: Record<string, unknown> | ((read: Read) => Promise<Record<string, unknown>>);
}

export interface Scope {
  readonly tenantId: string;
  readonly companyId: string;
}

/** The context the server builds for a signed-in member, without a session. */
export function contextOf(scope: Scope, ids: CastIds, who: CastKey): AuthorizedContext {
  return { ...scope, actorType: "human", actorId: ids[who], permissions: ROLE_PERMISSIONS[CAST[who].role] };
}

export function readAs(db: OzenoDb, ctx: AuthorizedContext, who: CastKey): Read {
  return async (name, input = {}) => {
    const read = READS.find((candidate) => candidate.name === name);
    if (read === undefined) {
      throw new Error(`The demo uses a read that does not exist: ${name}`);
    }
    if (!read.permissions.some((permission) => ctx.permissions.has(permission))) {
      throw new PermissionDeniedError(`${CAST[who].name} may not read ${name}`);
    }
    return read.run(db, { name: CAST[who].name, context: ctx }, read.input.parse(input));
  };
}

/** Sorts by date and keeps the given order within a day, so a chapter can rely on its own order. */
export function timeline(steps: readonly Step[]): readonly Step[] {
  return steps
    .map((step, index) => ({ step, index }))
    .sort((a, b) => (a.step.date === b.step.date ? a.index - b.index : a.step.date < b.step.date ? -1 : 1))
    .map(({ step }) => step);
}

/**
 * Runs the steps in one transaction the caller opened. Each is checked and parsed as `executeCommand`
 * does for a person, and audited under that person's name.
 */
export async function runSteps(db: OzenoDb, scope: Scope, ids: CastIds, steps: readonly Step[]): Promise<void> {
  for (const step of timeline(steps)) {
    const command = COMMANDS.get(step.action);
    if (command === undefined) {
      throw new Error(`The demo uses an action that does not exist: ${step.action}`);
    }
    const ctx = contextOf(scope, ids, step.as);
    assertPermitted(ctx, command.permissions, "all");
    const raw = typeof step.input === "function" ? await step.input(readAs(db, ctx, step.as)) : step.input;
    await runCommand(db, ctx, command, command.input.parse(raw));
  }
}
