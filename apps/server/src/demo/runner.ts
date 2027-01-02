import { PermissionDeniedError } from "@ozeno/kernel";
import { assertPermitted, ROLE_PERMISSIONS, runCommand, type AuthorizedContext, type OzenoDb } from "@ozeno/kernel/db";
import { COMMANDS } from "../actions.js";
import { savePurchasingSettings } from "../commands.js";
import { READS } from "../reads.js";
import { CAST, type CastIds, type CastKey } from "./cast.js";

/** Looks something up as the person taking the step, through a registered read. */
export type Read = (name: string, input?: Record<string, unknown>) => Promise<unknown>;

/** What an earlier step answered, by that step's `key`: the order it created, the invoice it posted. */
export type Got = (key: string) => unknown;

/**
 * One thing a cast member does: a registered action with the input a person would send
 * (specs/demo-company.spec.md §3). An input that needs an id the system assigned takes it from the
 * answer of an earlier step, as the web app does, or looks it up with a read.
 */
export interface Step {
  /** The day it happens. Steps run in date order, and in the order given within a day. */
  readonly date: string;
  readonly as: CastKey;
  readonly action: string;
  readonly input: Record<string, unknown> | ((read: Read, got: Got) => Promise<Record<string, unknown>> | Record<string, unknown>);
  /** A name for this step's answer, so that a later step can use it. */
  readonly key?: string;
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

/** Gives a step the transaction it runs in. It may run the step again when the transaction was cancelled. */
export type InTransaction = <T>(work: (db: OzenoDb) => Promise<T>) => Promise<T>;

/** Runs the steps in one transaction the caller opened. */
export const runSteps = (db: OzenoDb, scope: Scope, ids: CastIds, steps: readonly Step[]): Promise<void> => runStepsIn((work) => work(db), scope, ids, steps);

/**
 * Runs each step in the transaction `inTransaction` gives it. Each is checked and parsed as
 * `executeCommand` does for a person, and audited under that person's name.
 */
export async function runStepsIn(inTransaction: InTransaction, scope: Scope, ids: CastIds, steps: readonly Step[]): Promise<void> {
  const answers = new Map<string, unknown>();
  const got: Got = (key) => {
    if (!answers.has(key)) {
      throw new Error(`The demo uses the answer of a step that has not run: ${key}`);
    }
    return answers.get(key);
  };
  for (const step of timeline(steps)) {
    // The purchasing limits have a route of their own, so that no agent can propose looser ones.
    const command = step.action === savePurchasingSettings.name ? savePurchasingSettings : COMMANDS.get(step.action);
    if (command === undefined) {
      throw new Error(`The demo uses an action that does not exist: ${step.action}`);
    }
    const ctx = contextOf(scope, ids, step.as);
    assertPermitted(ctx, command.permissions, "all");
    const answer = await inTransaction(async (db) => {
      const raw = typeof step.input === "function" ? await step.input(readAs(db, ctx, step.as), got) : step.input;
      return runCommand(db, ctx, command, command.input.parse(raw));
    });
    if (step.key !== undefined) {
      if (answers.has(step.key)) {
        throw new Error(`Two steps of the demo share the key ${step.key}`);
      }
      answers.set(step.key, answer);
    }
  }
}
