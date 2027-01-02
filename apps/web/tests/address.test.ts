import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dropAddress, leadsNowhere, leaveProposal, proposalAddress, readProposalAddress, resolveAddress, sameAddress, showProposal, startOnAddress, type Place } from "../src/address";

/** What the server accepts as a tenant or company id (apps/server/src/app.ts): printable ASCII, 1 to 128 characters. */
const scopeId = fc.stringOf(fc.integer({ min: 0x21, max: 0x7e }).map((code) => String.fromCharCode(code)), { minLength: 1, maxLength: 128 });
const address = fc.record({ tenantId: scopeId, companyId: scopeId, proposalId: fc.uuid() });

const ID = "0b8f6d0e-3c1a-4c55-9d7e-2f1a6b7c8d9e";

/** A browser's history and address, as far as the module uses them. */
function browser(start = "/"): Place & { readonly steps: { url: string; state: unknown }[]; at: number } {
  const steps = [{ url: start, state: null as unknown }];
  const place = {
    steps,
    at: 0,
    get location() {
      const url = new URL(steps[place.at]!.url, "https://ozeno.test");
      return { pathname: url.pathname, search: url.search, hash: url.hash };
    },
    history: {
      get state() {
        return steps[place.at]!.state;
      },
      pushState(state: unknown, _unused: string, url: string) {
        steps.splice(place.at + 1, steps.length, { url, state });
        place.at += 1;
      },
      replaceState(state: unknown, _unused: string, url: string) {
        steps[place.at] = { url, state };
      },
      back() {
        place.at = Math.max(0, place.at - 1);
      },
    },
  };
  return place;
}

describe("I-PHONE-12: the address of a proposal", () => {
  it("gives back every id the server accepts", () => {
    fc.assert(
      fc.property(address, (one) => {
        const written = proposalAddress(one);
        expect(readProposalAddress(written)).toEqual(one);
        // A browser hands the fragment back as it was written.
        expect(readProposalAddress(new URL(`https://ozeno.test/${written}`).hash)).toEqual(one);
      }),
      { numRuns: 500 },
    );
  });

  it("keeps ids that hold the signs of the address itself apart", () => {
    const one = { tenantId: "a/b", companyId: "c=d%2Fe#f", proposalId: ID };
    const written = proposalAddress(one);
    expect(written.split("/")).toHaveLength(3);
    expect(readProposalAddress(written)).toEqual(one);
  });

  it("is not there for any other fragment", () => {
    for (const hash of ["", "#", "#invite=abc", "#reset=abc", "#proposals=a/b/c", "proposal=a/b/c"]) {
      expect(readProposalAddress(hash)).toBeNull();
    }
  });

  it("is broken when a part is missing, not an id, or cannot be decoded", () => {
    const broken = [
      "#proposal=",
      "#proposal=demo/kayu-raya",
      `#proposal=demo/kayu-raya/${ID}/more`,
      `#proposal=/kayu-raya/${ID}`,
      `#proposal=demo//${ID}`,
      "#proposal=demo/kayu-raya/not-an-id",
      `#proposal=demo/kayu-raya/${ID.toUpperCase()}`,
      `#proposal=de%20mo/kayu-raya/${ID}`,
      `#proposal=demo/kayu%0Araya/${ID}`,
      `#proposal=%E0%A4%A/kayu-raya/${ID}`,
      `#proposal=${"x".repeat(129)}/kayu-raya/${ID}`,
      `#proposal=dém/kayu-raya/${ID}`,
    ];
    for (const hash of broken) {
      expect(readProposalAddress(hash), hash).toBe("broken");
    }
  });

  it("never throws, whatever the fragment", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const read = readProposalAddress(`#proposal=${text}`);
        expect(read === "broken" || (read !== null && typeof read.proposalId === "string")).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("gives one answer for a broken address and for a company the person does not belong to", () => {
    const mine = [{ tenantId: "demo", companyId: "kayu-raya", role: "owner" }];
    expect(resolveAddress(null, mine)).toEqual({ kind: "none" });
    expect(resolveAddress("broken", mine)).toEqual({ kind: "cannot" });
    expect(resolveAddress({ tenantId: "demo", companyId: "other", proposalId: ID }, mine)).toEqual({ kind: "cannot" });
    expect(resolveAddress({ tenantId: "other", companyId: "kayu-raya", proposalId: ID }, mine)).toEqual({ kind: "cannot" });
    expect(resolveAddress({ tenantId: "demo", companyId: "kayu-raya", proposalId: ID }, [])).toEqual({ kind: "cannot" });
    expect(resolveAddress({ tenantId: "demo", companyId: "kayu-raya", proposalId: ID }, mine)).toEqual({ kind: "open", membership: mine[0], proposalId: ID });
  });

  it("compares addresses by what they name", () => {
    const one = { tenantId: "demo", companyId: "kayu-raya", proposalId: ID };
    expect(sameAddress(one, { ...one })).toBe(true);
    expect(sameAddress(one, { ...one, companyId: "other" })).toBe(false);
    expect(sameAddress(null, null)).toBe(true);
    expect(sameAddress("broken", "broken")).toBe(true);
    expect(sameAddress(one, null)).toBe(false);
    expect(sameAddress(one, "broken")).toBe(false);
  });
});

describe("Back on a phone returns to the list (specs/phone.spec.md §4)", () => {
  const one = { tenantId: "demo", companyId: "kayu-raya", proposalId: ID };
  const hash = proposalAddress(one);

  it("adds a step when a proposal is chosen, and goes back over it to close", () => {
    const place = browser("/");
    showProposal(place, one, true);
    expect(place.steps.map((step) => step.url)).toEqual(["/", `/${hash}`]);
    expect(leaveProposal(place)).toBe(true);
    expect(place.location.hash).toBe("");
    expect(place.at).toBe(0);
  });

  it("puts the list under an address the app starts on, once", () => {
    const place = browser(`/${hash}`);
    startOnAddress(place, true);
    startOnAddress(place, true);
    expect(place.steps.map((step) => step.url)).toEqual(["/", `/${hash}`]);
    expect(readProposalAddress(place.location.hash)).toEqual(one);
    place.history.back();
    expect(place.location.hash).toBe("");
  });

  it("puts the list under a broken address too, so Back never leaves Ozeno from it", () => {
    const place = browser("/#proposal=nonsense");
    startOnAddress(place, true);
    expect(place.steps.map((step) => step.url)).toEqual(["/", "/#proposal=nonsense"]);
  });

  it("leaves every other start alone", () => {
    for (const start of ["/", "/#invite=abc", "/#reset=abc"]) {
      const place = browser(start);
      startOnAddress(place, true);
      expect(place.steps.map((step) => step.url)).toEqual([start]);
    }
  });

  it("keeps the rest of the page's address", () => {
    const place = browser("/?from=mail");
    showProposal(place, one, true);
    expect(place.steps.at(-1)!.url).toBe(`/?from=mail${hash}`);
    dropAddress(place);
    expect(place.steps.at(-1)!.url).toBe("/?from=mail");
  });
});

describe("at a desk a chosen proposal replaces the address and adds no step", () => {
  const one = { tenantId: "demo", companyId: "kayu-raya", proposalId: ID };
  const other = { ...one, proposalId: "11111111-2222-4333-8444-555555555555" };

  it("replaces", () => {
    const place = browser("/");
    startOnAddress(place, false);
    showProposal(place, one, false);
    showProposal(place, other, false);
    expect(place.steps.map((step) => step.url)).toEqual([`/${proposalAddress(other)}`]);
    expect(leaveProposal(place)).toBe(false);
    expect(place.steps.map((step) => step.url)).toEqual(["/"]);
  });

  it("takes the address away when the person goes elsewhere, and touches no other fragment", () => {
    const place = browser(`/${proposalAddress(one)}`);
    dropAddress(place);
    expect(place.steps).toEqual([{ url: "/", state: null }]);
    const invited = browser("/#invite=abc");
    dropAddress(invited);
    expect(invited.steps[0]!.url).toBe("/#invite=abc");
  });
});

describe("I-PHONE-12: every address that leads nowhere gets the one page", () => {
  const mine = [{ tenantId: "demo", companyId: "kayu-raya" }];
  const fine = { mayApprove: true, unopenable: null, refused: false };
  const open = resolveAddress({ tenantId: "demo", companyId: "kayu-raya", proposalId: ID }, mine);

  it("opens a proposal of the person's own company", () => {
    expect(leadsNowhere(open, fine)).toBe(false);
    expect(leadsNowhere(resolveAddress(null, mine), { mayApprove: false, unopenable: ID, refused: true })).toBe(false);
  });

  it("leads nowhere when broken, in another company, unknown, not allowed, or refused by the server", () => {
    expect(leadsNowhere(resolveAddress("broken", mine), fine)).toBe(true);
    expect(leadsNowhere(resolveAddress({ tenantId: "demo", companyId: "other", proposalId: ID }, mine), fine)).toBe(true);
    expect(leadsNowhere(open, { ...fine, unopenable: ID })).toBe(true);
    expect(leadsNowhere(open, { ...fine, mayApprove: false })).toBe(true);
    expect(leadsNowhere(open, { ...fine, refused: true })).toBe(true);
  });

  it("does not hold an earlier proposal's answer against another one", () => {
    expect(leadsNowhere(open, { ...fine, unopenable: "11111111-2222-4333-8444-555555555555" })).toBe(false);
  });
});
