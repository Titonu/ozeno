/**
 * The address of one proposal: `#proposal=<tenantId>/<companyId>/<proposalId>` (specs/phone.spec.md §4).
 * It is in the fragment, so it reaches no server log. Nothing here touches the page: the shell hands in
 * the window's history, which is what makes this testable without a browser.
 */

export interface ProposalAddress {
  readonly tenantId: string;
  readonly companyId: string;
  readonly proposalId: string;
}

/** `"broken"`: the fragment says it is a proposal address, but its parts are not what the server accepts. */
export type ReadAddress = ProposalAddress | "broken" | null;

const PREFIX = "#proposal=";
/** The server's rule for a tenant or company id: printable ASCII, 1 to 128 characters. */
const SCOPE_ID = /^[\x21-\x7E]{1,128}$/;
/** The server makes a proposal's id itself. */
const PROPOSAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Writes the fragment. Each part is percent-encoded, because an operator's ids may hold `/`, `=` or `%`. */
export function proposalAddress({ tenantId, companyId, proposalId }: ProposalAddress): string {
  return `${PREFIX}${[tenantId, companyId, proposalId].map(encodeURIComponent).join("/")}`;
}

/** Reads a fragment. Null when it is not a proposal address at all. */
export function readProposalAddress(hash: string): ReadAddress {
  if (!hash.startsWith(PREFIX)) {
    return null;
  }
  const parts = hash.slice(PREFIX.length).split("/");
  if (parts.length !== 3) {
    return "broken";
  }
  let decoded: string[];
  try {
    decoded = parts.map(decodeURIComponent);
  } catch {
    return "broken";
  }
  const [tenantId, companyId, proposalId] = decoded as [string, string, string];
  return SCOPE_ID.test(tenantId) && SCOPE_ID.test(companyId) && PROPOSAL_ID.test(proposalId) ? { tenantId, companyId, proposalId } : "broken";
}

export const sameAddress = (one: ReadAddress, other: ReadAddress): boolean =>
  one === other || (one !== null && other !== null && one !== "broken" && other !== "broken" && one.tenantId === other.tenantId && one.companyId === other.companyId && one.proposalId === other.proposalId);

interface Membership {
  readonly tenantId: string;
  readonly companyId: string;
}

/**
 * What an address means for the person who is signed in. A broken address and a company they do not belong
 * to are the same answer, so the page cannot tell an outsider which it was.
 */
export function resolveAddress<M extends Membership>(address: ReadAddress, memberships: readonly M[]): { readonly kind: "none" } | { readonly kind: "cannot" } | { readonly kind: "open"; readonly membership: M; readonly proposalId: string } {
  if (address === null) {
    return { kind: "none" };
  }
  if (address === "broken") {
    return { kind: "cannot" };
  }
  const membership = memberships.find((one) => one.tenantId === address.tenantId && one.companyId === address.companyId);
  return membership === undefined ? { kind: "cannot" } : { kind: "open", membership, proposalId: address.proposalId };
}

/**
 * Whether an address leads nowhere for this person. Every such case gets the one page that does not say which it
 * is: a broken address, a company they are not in or were removed from, a role without Approvals, and a proposal
 * the server does not give them.
 */
export function leadsNowhere(
  resolved: ReturnType<typeof resolveAddress>,
  found: {
    /** The role in the addressed company may open Approvals. */
    readonly mayApprove: boolean;
    /** The proposal the server answered "not there" for. */
    readonly unopenable: string | null;
    /** The server refused the addressed company to this person. */
    readonly refused: boolean;
  },
): boolean {
  if (resolved.kind !== "open") {
    return resolved.kind === "cannot";
  }
  return !found.mayApprove || found.refused || found.unopenable === resolved.proposalId;
}

/** The part of `window.history` and `window.location` this module uses. */
export interface Place {
  readonly location: { readonly pathname: string; readonly search: string; readonly hash: string };
  readonly history: {
    readonly state: unknown;
    pushState(state: unknown, unused: string, url: string): void;
    replaceState(state: unknown, unused: string, url: string): void;
    back(): void;
  };
}

/** Marks the step that shows a proposal above the list, so closing it can go back instead of adding a step. */
const OVER_LIST = { ozOverList: true } as const;
const isOverList = (state: unknown): boolean => typeof state === "object" && state !== null && (state as { ozOverList?: unknown }).ozOverList === true;

const page = (place: Place) => `${place.location.pathname}${place.location.search}`;

/**
 * When the app starts on a proposal's address on a phone, the list is put under it first. Back then
 * returns to the list and does not leave Ozeno. Run once, before anything reads the history.
 */
export function startOnAddress(place: Place, phone: boolean): void {
  if (phone && readProposalAddress(place.location.hash) !== null && !isOverList(place.history.state)) {
    const hash = place.location.hash;
    place.history.replaceState(null, "", page(place));
    place.history.pushState(OVER_LIST, "", `${page(place)}${hash}`);
  }
}

/** The person chose a proposal. On a phone that is a step Back can undo; at a desk the address is replaced. */
export function showProposal(place: Place, address: ProposalAddress, phone: boolean): void {
  const url = `${page(place)}${proposalAddress(address)}`;
  if (phone && !isOverList(place.history.state)) {
    place.history.pushState(OVER_LIST, "", url);
  } else {
    place.history.replaceState(place.history.state, "", url);
  }
}

/**
 * Leaves the proposal for the list. Returns true when it went back a step: the address then changes a
 * moment later, and the browser says so with `popstate`.
 */
export function leaveProposal(place: Place): boolean {
  if (isOverList(place.history.state)) {
    place.history.back();
    return true;
  }
  place.history.replaceState(null, "", page(place));
  return false;
}

/** Takes the address away without a step, for when the person goes to another page or company. */
export function dropAddress(place: Place): void {
  if (readProposalAddress(place.location.hash) !== null) {
    place.history.replaceState(null, "", page(place));
  }
}
