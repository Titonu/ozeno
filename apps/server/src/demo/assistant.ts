import { z } from "zod";
import { authorizedRead, ROLE_PERMISSIONS, type AuthorizedContext, type ProposalSummary } from "@ozeno/kernel/db";
import type { Pool } from "pg";
import { proposalEngine } from "../actions.js";
import { AGENT_PERMISSIONS, createAgent, listAgents, revokeAgent, type AgentIdentity } from "../agents.js";
import { loginUser, logoutSession } from "../auth.js";
import { READS } from "../reads.js";
import { accountId, contactId, productId } from "./base.js";
import { CAST, type CastIds, type CastKey } from "./cast.js";
import { daysBefore } from "./dates.js";
import { demoId } from "./ids.js";
import { buyPrice, TAX_BPS } from "./plan.js";
import { contextOf, type Read, type Scope } from "./runner.js";
import { saleId } from "./selling.js";

/**
 * The Assistant chapter (specs/demo-company.spec.md §4, §6): an agent proposes, people decide. Three
 * proposals are left waiting, one was approved and one rejected. It runs after the people's chapters,
 * because the proposal engine commits each proposal by itself.
 */

export const ASSISTANT_NAME = "Kayu Raya assistant";

/** What the assistant may do. It reads and proposes in sales, purchasing, stock and the books, and never receives goods. */
const ASSISTANT_PERMISSIONS = ["crm:read", "crm:write", "accounting:read", "accounting:write", "purchase:read", "purchase:write", "inventory:read"] as const;

/** The password given does not sign the owner in, so the assistant cannot be created. Nothing was changed. */
export class DemoSignInError extends Error {
  constructor(email: string = CAST.sari.email) {
    super(`The password does not sign ${email} in, so the assistant's chapter was not built. These accounts keep the password they were first given. After a wrong password, wait a moment before the next try`);
    this.name = "DemoSignInError";
  }
}

/** The assistant was revoked, has expired or was given other rights: its chapter cannot be finished. Nothing was changed. */
export class DemoAssistantGoneError extends Error {
  constructor() {
    super(`An agent called "${ASSISTANT_NAME}" is in this company, and it was revoked, has expired or holds other rights than the demo's. Its chapter cannot be finished. Create a new demo company under another name`);
    this.name = "DemoAssistantGoneError";
  }
}

/** The company does not hold what the assistant's proposals are about, or was built for another day. Nothing was changed. */
export class DemoNotReadyError extends Error {
  constructor(why: string) {
    super(`The assistant's chapter was not built, and nothing was changed: ${why}. It needs every other chapter, built for the same day: give that day with --today, or leave the chapter out with --chapters`);
    this.name = "DemoNotReadyError";
  }
}

interface Proposal {
  /** Fixed for good. The engine makes a proposal with a key it has seen only once, so none is made twice (§3). */
  readonly key: string;
  /** One proposal for each action, so that a later run can tell which are there whatever day it is built for. */
  readonly action: string;
  readonly reason: string;
  readonly input: (read: Read, today: string) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Left out, the proposal waits. */
  readonly decision?: { readonly by: CastKey; readonly approve: boolean; readonly reason?: string };
}

const invoiceRows = z.object({ rows: z.array(z.object({ id: z.string(), status: z.string() })) });
const orderState = z.object({ status: z.string() });

export const PROPOSALS: readonly Proposal[] = [
  {
    key: "demo/restock-teak-oil",
    action: "purchase.order.create",
    reason: "Teak oil is down to 3 cans and its level is 6. Nine cans bring it back to 12, and nothing is on order.",
    input: (_read, today) => ({
      id: demoId("purchase/proposed-oil"),
      vendorPartyId: contactId("toko-cat-warna-alam"),
      orderDate: today,
      expectedDate: daysBefore(today, -5),
      lines: [{ productId: productId("FN-OIL"), quantity: "9", unitPriceMinor: buyPrice("FN-OIL"), taxRateBps: TAX_BPS }],
    }),
  },
  {
    key: "demo/hotel-payment",
    action: "accounting.payment.record",
    reason: "Today's bank statement shows Rp 20,000,000 from Hotel Nusa Indah. Their invoice is 18 days late, so I put it there.",
    async input(read, today) {
      const { rows } = invoiceRows.parse(await read("accounting.invoice.list", { partyId: contactId("hotel-nusa-indah"), direction: "customer_invoice", status: "posted", limit: 100 }));
      if (rows.length !== 1) {
        throw new Error("The demo expected one unpaid invoice to Hotel Nusa Indah");
      }
      return { id: demoId("payment/proposed-hotel"), invoiceId: rows[0]!.id, amountMinor: "20000000", paymentDate: today, accountId: await accountId(read, "1000") };
    },
  },
  {
    key: "demo/new-contact",
    action: "crm.contact.create",
    reason: "They wrote to ask for a quote for forty dining chairs.",
    input: () => ({ id: demoId("contact/proposed-hotel-bukit-cemara"), kind: "organization", name: "Hotel Bukit Cemara" }),
  },
  {
    key: "demo/new-deal",
    action: "crm.opportunity.create",
    reason: "Kopi Senja opens a second café next month and asked what ten bar stools would cost.",
    input: (_read, today) => ({
      id: demoId("deal/proposed-kopi-senja"),
      partyId: contactId("kopi-senja"),
      title: "Ten bar stools for the second café",
      expectedRevenueMinor: "12500000",
      expectedCloseDate: daysBefore(today, -30),
    }),
    decision: { by: "dewi", approve: true },
  },
  {
    key: "demo/cancel-order",
    action: "crm.order.cancel",
    reason: "Nothing was delivered on this order and the customer has not answered for three days.",
    async input(read) {
      if (orderState.parse(await read("crm.order.get", { orderId: saleId("garis") })).status !== "confirmed") {
        throw new Error("The demo expected the architects' order to be confirmed and not delivered");
      }
      return { orderId: saleId("garis") };
    },
    decision: { by: "dewi", approve: false, reason: "They confirmed by phone yesterday. The desks are on order for them." },
  },
];

/** The assistant as the server sees an agent: the permissions stored for it, limited to what its creator, the owner, may do. */
export function assistantIdentity(scope: Scope, agentId: string, stored: readonly string[]): AgentIdentity {
  const granted = new Set(stored);
  return {
    name: ASSISTANT_NAME,
    context: { ...scope, actorType: "agent", actorId: agentId, agentId, permissions: new Set(AGENT_PERMISSIONS.filter((permission) => granted.has(permission) && ROLE_PERMISSIONS.owner.has(permission))) },
  };
}

/** A registered read, run for someone and checked as the server checks it. */
function readFor(pool: Pool, reader: AgentIdentity): Read {
  return (name, input = {}) => {
    const read = READS.find((candidate) => candidate.name === name);
    if (read === undefined) {
      throw new Error(`The demo uses a read that does not exist: ${name}`);
    }
    return authorizedRead(pool, reader.context, read.permissions, "any", (db) => read.run(db, reader, read.input.parse(input)));
  };
}

const byAssistant = async (pool: Pool, ctx: AuthorizedContext): Promise<readonly ProposalSummary[]> =>
  (await proposalEngine.list(pool, ctx)).proposals.filter((proposal) => proposal.agent.name === ASSISTANT_NAME);

/** The state a proposal of the chapter ends in. One that waits may have expired since: a demo ages (§5). */
const wanted = (proposal: Proposal): readonly ProposalSummary["status"][] =>
  proposal.decision === undefined ? ["pending", "expired", "approved", "rejected"] : [proposal.decision.approve ? "approved" : "rejected"];
const doneOf = (proposal: Proposal, found: readonly ProposalSummary[]): ProposalSummary | undefined =>
  found.find((each) => each.action === proposal.action && wanted(proposal).includes(each.status));

/**
 * True when every proposal of the chapter is there, and the two that were decided are decided as the
 * chapter decides them. Needs no password, so a second run of a finished demo asks for none. It reads
 * the newest 200 proposals a person can see: in a company with more, it may say false for a finished
 * chapter, and the run that follows then changes nothing.
 */
export async function assistantComplete(pool: Pool, scope: Scope, ids: CastIds): Promise<boolean> {
  const found = await byAssistant(pool, contextOf(scope, ids, "sari"));
  return PROPOSALS.every((proposal) => doneOf(proposal, found) !== undefined);
}

const periods = z.object({ rows: z.array(z.object({ startDate: z.string(), endDate: z.string() })) });

/**
 * Creates the assistant, or takes the one that is there, and makes what is missing of its chapter.
 * Answers whether it changed anything. Before it writes, it checks that every missing proposal can be
 * made, so a company that lacks a chapter, or was built for another day, is refused untouched.
 *
 * It signs in as the owner, because only a signed-in owner can create an agent, and signs out again.
 * The agent's token is not kept: the build never needs it. `ownerEmail` is the owner's address where
 * the cast has other addresses than the usual ones, as in a sandbox of the public demo site.
 */
export async function runAssistant(pool: Pool, scope: Scope, ids: CastIds, password: string, today: string, ownerEmail: string = CAST.sari.email): Promise<boolean> {
  const owner = contextOf(scope, ids, "sari");
  const asOwner = readFor(pool, { name: CAST.sari.name, context: owner });
  const seen = await byAssistant(pool, owner);
  const missing = PROPOSALS.filter((proposal) => doneOf(proposal, seen) === undefined);
  if (missing.length > 0) {
    try {
      for (const proposal of missing) {
        await proposal.input(asOwner, today);
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : "a record is missing";
      throw new DemoNotReadyError(why.charAt(0).toLowerCase() + why.slice(1));
    }
    const open = periods.parse(await asOwner("accounting.period.list", { status: "open", limit: 100 })).rows;
    if (!open.some((period) => period.startDate <= today && today <= period.endDate)) {
      throw new DemoNotReadyError(`no open period holds ${today}`);
    }
  }

  const session = await loginUser(pool, ownerEmail, password);
  if (session === undefined) {
    throw new DemoSignInError(ownerEmail);
  }
  let agent: AgentIdentity;
  let changed = false;
  try {
    const named = async () => (await listAgents(pool, session, scope)).filter((each) => each.name === ASSISTANT_NAME);
    const usable = (each: { readonly status: string; readonly permissions: readonly string[] }): boolean => each.status === "active" && ASSISTANT_PERMISSIONS.every((permission) => each.permissions.includes(permission));
    let existing = await named();
    if (existing.length > 0 && !existing.some(usable)) {
      throw new DemoAssistantGoneError();
    }
    if (existing.length === 0) {
      await createAgent(pool, session, scope, ASSISTANT_NAME, ASSISTANT_PERMISSIONS);
      changed = true;
      existing = await named();
    }
    // Two runs at once may each have made one. Both then take the older, and the other is revoked.
    const [first, ...others] = existing.filter(usable).sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1));
    for (const other of others) {
      await revokeAgent(pool, session, scope, other.id);
    }
    agent = assistantIdentity(scope, first!.id, first!.permissions);
  } finally {
    await logoutSession(pool, session);
  }

  // An agent sees only its own proposals, so this list is short whatever else the company holds.
  const own = async () => (await proposalEngine.list(pool, agent.context)).proposals;
  const read = readFor(pool, agent);
  for (const proposal of PROPOSALS) {
    const earlier = await own();
    if (doneOf(proposal, earlier) !== undefined) {
      continue;
    }
    // One that expired or was withdrawn before it was decided is made again, under the next key.
    const spent = earlier.filter((each) => each.action === proposal.action && each.status !== "pending").length;
    const waiting = earlier.find((each) => each.action === proposal.action && each.status === "pending");
    const id =
      waiting?.id ??
      (await proposalEngine.submit(pool, agent.context, agent.name, { action: proposal.action, input: await proposal.input(read, today), reason: proposal.reason, idempotencyKey: spent === 0 ? proposal.key : `${proposal.key}/${spent + 1}` }))
        .proposal.id;
    changed = true;
    if (proposal.decision === undefined) {
      continue;
    }
    const decider = contextOf(scope, ids, proposal.decision.by);
    try {
      if (proposal.decision.approve) {
        const { preview } = await proposalEngine.get(pool, decider, id);
        const outcome = await proposalEngine.approve(pool, decider, id, preview.version);
        if (outcome.status !== "approved") {
          throw new Error(`The demo's proposal to ${proposal.action} could not be approved as it was previewed`);
        }
      } else {
        await proposalEngine.reject(pool, decider, id, proposal.decision.reason);
      }
    } catch (error) {
      // Another run of the command may have decided it in the meantime, the same way.
      if (doneOf(proposal, await own()) === undefined) {
        throw error;
      }
    }
  }
  return changed;
}
