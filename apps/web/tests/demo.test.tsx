import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, fetchContacts, fetchDemo, fetchMe, runAction, setScope, setSignedOutHandler, startDemo, switchPerson, type MeResponse } from "../src/api";
import { demoPerson, PEOPLE, PERSON_KEYS, resetMoment, timeLeft } from "../src/demo";
import { errorText, UNREACHABLE } from "../src/errors";
import { BandView, ChoosePerson, SignInView, WaitingNotice } from "../src/screens/Demo";
import { signInError } from "../src/screens/Login";
import { Members } from "../src/screens/Members";
import { currentSession, onOtherTab, setFull, traffic } from "../src/traffic";

/** specs/demo-site.spec.md §8 and SITE-18 to 20. */

const nothing = () => undefined;
const RESETS = "2027-01-03T00:00:00.000Z";
const fetchMock = vi.fn<typeof fetch>();
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const wait = (seconds: number) => answer(429, { error: "Too many requests. Try again in a moment" }, { "retry-after": String(seconds) });
const FULL = { error: "This demo company is full. Start a new one", full: true };
const failure = (work: Promise<unknown>): Promise<unknown> => work.then(() => "no failure", (error: unknown) => error);

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  setScope({ tenantId: "demo", companyId: "kr-k7f3q9x2m4t8w1zc" });
});
afterEach(() => {
  setFull(false);
  setSignedOutHandler(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("who is in a demo company", () => {
  const me = (email: string, ...companies: [string, string][]): MeResponse => ({
    user: { id: "u", email },
    memberships: companies.map(([tenantId, companyId]) => ({ tenantId, companyId, companyName: "PT Kayu Raya", role: "owner" as const, permissions: [] })),
    resetNotices: [],
  });
  const BOX: [string, string] = ["demo", "kr-k7f3q9x2m4t8w1zc"];

  it("goes by the company's name, not by the person's", () => {
    expect(demoPerson(me("budi@k7f3q9x2m4t8w1zc.kayuraya.example", BOX))).toBe("budi");
    expect(demoPerson(null)).toBeNull();
    expect(demoPerson(me("budi@kayuraya.example", ["demo", "kayu-raya"]))).toBeNull();
    expect(demoPerson(me("budi@kayuraya.example", ["acme", BOX[1]]))).toBeNull();
    expect(demoPerson(me("budi@kayuraya.example", BOX, ["demo", "kayu-raya"]))).toBeNull();
    expect(demoPerson(me("someone@kayuraya.example", BOX))).toBeNull();
    expect(demoPerson(me("budi@kayuraya.example"))).toBeNull();
  });

  it("names the same five people, in the same roles, as the server creates", () => {
    const cast = readFileSync(new URL("../../server/src/demo/cast.ts", import.meta.url), "utf8");
    const theirs = [...cast.matchAll(/^ {2}(\w+): \{ name: "([^"]+)", email: "[^"]+", role: "(\w+)" \}/gm)].map(([, key, name, role]) => [key, name, role]);
    expect(theirs).toHaveLength(5);
    expect(PERSON_KEYS.map((key) => [key, PEOPLE[key].name, PEOPLE[key].role])).toEqual(theirs);
  });
});

describe("the time of the reset", () => {
  it("counts down in hours and minutes", () => {
    const at = (text: string) => timeLeft(RESETS, Date.parse(text));
    expect(at("2027-01-02T18:48:00Z")).toBe("5 h 12 min");
    expect(at("2027-01-02T22:00:00Z")).toBe("2 h 0 min");
    expect(at("2027-01-02T23:48:30Z")).toBe("11 min");
    expect(at("2027-01-02T23:59:30Z")).toBe("less than a minute");
    expect(at("2027-01-03T04:00:00Z")).toBe("less than a minute");
  });

  it("is said in the reader's own time", () => {
    expect(resetMoment(RESETS, "Asia/Jakarta")).toBe("07:00 on Sunday");
    expect(resetMoment(RESETS, "America/New_York")).toBe("19:00 on Saturday");
  });
});

describe("SITE-18: the sign-in page", () => {
  it("shows five buttons, each with a role and what the person does, and no password form", () => {
    const html = renderToStaticMarkup(<ChoosePerson resetsAt={RESETS} onSignedIn={nothing} />);
    expect(html.match(/<button/g)).toHaveLength(5);
    for (const key of PERSON_KEYS) {
      expect(html).toContain(`${PEOPLE[key].name}, ${PEOPLE[key].role}`);
      expect(html).toContain(PEOPLE[key].does);
    }
    expect(html).toContain("Invented data. This company is yours until ");
    expect(html).not.toContain("<input");
  });

  it("knows a demo only from its answer: 401 and 404 are any other installation's, and sign nobody out", async () => {
    const signedOut = vi.fn();
    setSignedOutHandler(signedOut);
    fetchMock.mockImplementation(async () => answer(200, { resetsAt: RESETS }));
    expect(await fetchDemo()).toEqual({ resetsAt: RESETS });
    for (const status of [401, 404]) {
      fetchMock.mockImplementation(async () => answer(status, { error: "x" }));
      expect(await fetchDemo()).toBeNull();
    }
    fetchMock.mockImplementation(async () => answer(500, { error: "x" }));
    expect(await failure(fetchDemo())).toBeInstanceOf(ApiError);
    expect(signedOut).not.toHaveBeenCalled();
  });
});

describe("SITE-19: the band", () => {
  const band = (props: Partial<Parameters<typeof BandView>[0]> = {}) =>
    renderToStaticMarkup(<BandView person="budi" left="5 h 12 min" full={false} busy={false} error={null} startsOpen onSwitch={nothing} onFresh={nothing} {...props} />);
  /** What stands between the tags. */
  const text = (html: string) => [...`>${html}<`.matchAll(/>([^<]*)</g)].map(([, words]) => words).join("");

  it("says what this is, who you are and when it resets, and lists the other four", () => {
    const html = band();
    expect(text(html)).toContain("Demo company· you are Budi Santoso, accountant · resets in 5 h 12 min");
    const listed = [...html.matchAll(/<li>(.*?)<\/li>/g)].map(([, item]) => text(item!));
    expect(listed).toEqual(["Sari Wijaya, owner", "Dewi Lestari, sales", "Agus Prasetyo, warehouse", "Rina Hartono, viewer"]);
    expect(band({ startsOpen: false })).toContain("hidden");
    expect(text(band({ left: null }))).not.toContain("resets");
  });

  it("uses neither Jade nor Indigo, nor the look of a state", () => {
    expect(band()).not.toContain("oz-state");
    expect(band()).not.toContain("oz-notice");
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) => selector!.includes(".oz-demo"));
    expect(rules.length).toBeGreaterThan(5);
    expect(rules.filter(([, , body]) => /--oz-(truth|agent)/.test(body!))).toEqual([]);
  });

  it("is above every page of the shell, for a person of a demo company only", () => {
    const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toMatch(/<div className="oz-main">\s*\{person !== null && <DemoBand /);
  });
});

describe("SITE-20: what the demo refuses", () => {
  it("is said in the server's words", async () => {
    fetchMock.mockImplementation(async () => answer(403, { error: "Not available in the demo" }));
    expect(errorText(await failure(runAction("x", {})), UNREACHABLE)).toBe("Not available in the demo");
  });

  it("a full company says so and offers a fresh one, until there is one", async () => {
    const band = () => renderToStaticMarkup(<BandView person="sari" left={null} full={traffic().full} busy={false} error={null} onSwitch={nothing} onFresh={nothing} />);
    expect(band()).not.toContain("full");
    fetchMock.mockImplementation(async () => answer(429, FULL));
    expect(errorText(await failure(runAction("x", {})), UNREACHABLE)).toBe(FULL.error);
    // Asked once: waiting would not help.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(band()).toContain(FULL.error);
    expect(band()).toMatch(/<button[^>]*>Start a new one<\/button>/);
    // Another person of the same company finds it just as full.
    fetchMock.mockImplementation(async () => answer(200, { ok: true }));
    await switchPerson("dewi");
    expect(traffic().full).toBe(true);
    await startDemo("sari", true);
    expect(JSON.parse(fetchMock.mock.lastCall![1]?.body as string)).toEqual({ as: "sari", fresh: true });
    expect(traffic().full).toBe(false);
  });

  it("Members shows the people and no way to change them", () => {
    const html = renderToStaticMarkup(<Members demo onError={nothing} onDone={nothing} />);
    expect(html).toContain("Invitations, role changes and reset links are off in the demo");
    expect([html.includes("Create invitation"), html.includes("<select"), html.includes("Action")]).toEqual([false, false, false]);
    const usual = renderToStaticMarkup(<Members onError={nothing} onDone={nothing} />);
    expect([usual.includes("Create invitation"), usual.includes("Action"), usual.includes("demo")]).toEqual([true, true, false]);
  });
});

describe("a request that is told to wait", () => {
  it("says so, and is sent again after the time given", async () => {
    fetchMock.mockImplementationOnce(async () => wait(5)).mockImplementation(async () => answer(200, { rows: [] }));
    const asked = fetchContacts({}, { limit: 50 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect([fetchMock.mock.calls.length, traffic().waiting]).toEqual([1, true]);
    expect(renderToStaticMarkup(<WaitingNotice />)).toContain("Too many requests. Trying again in a moment");
    await vi.advanceTimersByTimeAsync(1);
    expect(await asked).toEqual({ rows: [] });
    expect([fetchMock.mock.calls.length, traffic().waiting, renderToStaticMarkup(<WaitingNotice />)]).toEqual([2, false, ""]);
  });

  it("gives up after three tries, and does not wait for an hour or without a time", async () => {
    fetchMock.mockImplementation(async () => wait(5));
    const asked = failure(runAction("x", {}));
    await vi.advanceTimersByTimeAsync(60_000);
    expect([await asked, fetchMock.mock.calls.length]).toEqual([expect.any(ApiError), 3]);
    for (const res of [wait(3600), answer(429, { error: "This agent has too many proposals waiting" }), wait(0)]) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => res);
      expect(await failure(runAction("x", {}))).toBeInstanceOf(ApiError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("is never sent again in the name of the person switched to, and waits no longer", async () => {
    fetchMock.mockImplementationOnce(async () => wait(50)).mockImplementation(async () => answer(200, { ok: true }));
    const saving = failure(runAction("crm.contact.create", { name: "Toko" }));
    await vi.advanceTimersByTimeAsync(1_000);
    // Said to the visitor: this save was lost.
    expect(await switchPerson("dewi")).toEqual({ unfinished: true });
    expect([await saving, traffic().waiting]).toEqual([expect.any(ApiError), false]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(paths()).toEqual(["/api/v1/actions/crm.contact.create", "/api/v1/demo/switch"]);
  });

  it("goes on waiting when the switch is refused", async () => {
    fetchMock.mockImplementationOnce(async () => wait(5)).mockImplementationOnce(async () => answer(429, { error: "x" }, { "retry-after": "3600" })).mockImplementation(async () => answer(200, { ok: true }));
    const saving = runAction("crm.contact.create", { name: "Toko" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await failure(switchPerson("dewi"))).toBeInstanceOf(ApiError);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await saving).toEqual({ ok: true });
  });
});

const paths = () => fetchMock.mock.calls.map(([path]) => path);

describe("requests around a change of person", () => {
  /** An answer given by hand. */
  const held = () => {
    let give: (res: Response) => void = nothing;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => (give = resolve)));
    return (status: number, body: unknown) => give(answer(status, body));
  };

  it("lets a save on its way end first, and then loses nothing", async () => {
    const give = held();
    fetchMock.mockImplementation(async () => answer(200, { ok: true }));
    const saving = runAction("x", {});
    const switching = switchPerson("dewi");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(paths()).toEqual(["/api/v1/actions/x"]);
    give(200, { ok: true });
    expect([await saving, await switching]).toEqual([{ ok: true }, { unfinished: false }]);
  });

  it("does not wait for ever, and then says that a save may be lost", async () => {
    const signedOut = vi.fn();
    setSignedOutHandler(signedOut);
    const give = held();
    fetchMock.mockImplementation(async () => answer(200, { ok: true }));
    const saving = failure(runAction("x", {}));
    const switching = switchPerson("dewi");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await switching).toEqual({ unfinished: true });
    // The late refusal is the last person's, and signs nobody out. The next person's does.
    give(401, { error: "Sign in required" });
    expect([await saving, signedOut.mock.calls.length]).toEqual([expect.any(ApiError), 0]);
    fetchMock.mockImplementation(async () => answer(401, { error: "Sign in required" }));
    await failure(fetchMe());
    expect(signedOut).not.toHaveBeenCalled();
    await failure(fetchContacts({}, { limit: 50 }));
    expect(signedOut).toHaveBeenCalledTimes(1);
  });

  it("holds what is asked meanwhile: never sent after a switch, sent after one that was refused", async () => {
    for (const [status, sent] of [[200, false], [503, true]] as const) {
      fetchMock.mockReset();
      const give = held();
      fetchMock.mockImplementation(async () => answer(200, { rows: [] }));
      const switching = failure(switchPerson("dewi"));
      await vi.advanceTimersByTimeAsync(0);
      const asked = failure(fetchContacts({}, { limit: 50 }));
      await vi.advanceTimersByTimeAsync(100);
      expect(paths()).toEqual(["/api/v1/demo/switch"]);
      give(status, { error: "x" });
      await switching;
      expect((await asked) instanceof ApiError).toBe(!sent);
      expect(paths()).toHaveLength(sent ? 2 : 1);
    }
  });

  it("counts a broken connection as a change, because nobody knows", async () => {
    const before = currentSession();
    fetchMock.mockImplementation(async () => Promise.reject(new TypeError("Failed to fetch")));
    expect(await failure(switchPerson("dewi"))).toBeInstanceOf(TypeError);
    expect(currentSession()).toBe(before + 1);
  });

  it("follows another tab, and not itself", async () => {
    vi.useRealTimers();
    const follow = vi.fn();
    const stop = onOtherTab(follow);
    try {
      fetchMock.mockImplementation(async () => answer(200, { ok: true }));
      await switchPerson("dewi");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(follow).not.toHaveBeenCalled();
      const before = currentSession();
      const other = new BroadcastChannel("ozeno-demo-session");
      other.postMessage("another tab");
      await vi.waitFor(() => expect(follow).toHaveBeenCalledTimes(1));
      other.close();
      expect(currentSession()).toBe(before + 1);
    } finally {
      stop();
    }
  });
});

describe("how the pages are put together", () => {
  // The tests have no browser, so what ties the parts together is read from the source.
  const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

  it("SITE-18: the shell shows SignIn, which shows the five people only for a demo", () => {
    expect(source("App.tsx")).toMatch(/if \(me === null\) \{\s*return <SignIn /);
    expect(source("App.tsx")).not.toContain("<Login");
    const page = (demo: { resetsAt: string } | null | undefined) => renderToStaticMarkup(<SignInView demo={demo} onSignedIn={nothing} />);
    expect([page({ resetsAt: RESETS }).includes("Sari Wijaya"), page({ resetsAt: RESETS }).includes("Password")]).toEqual([true, false]);
    expect([page(null).includes("Sari Wijaya"), page(null).includes("Password")]).toEqual([false, true]);
    expect([page(undefined).includes("Sari Wijaya"), page(undefined).includes("Password")]).toEqual([false, false]);
  });

  it("SITE-19 and SITE-20: the band switches, and starts a fresh company as the same person", () => {
    expect(source("screens/Demo.tsx")).toMatch(/onSwitch=\{\(next\) => .*switchPerson\(next\)\)\}/);
    expect(source("screens/Demo.tsx")).toMatch(/onFresh=\{\(\) => .*startDemo\(person, true\)\)\}/);
  });

  it("the shell says when a request waits, and tells Members that this is a demo", () => {
    expect(source("App.tsx").match(/<WaitingNotice \/>/g)).toHaveLength(2);
    expect(source("App.tsx")).toMatch(/<Members [^>]*demo=\{person !== null\}/);
  });

  it("the next person is not sent to the proposal the last one had open", () => {
    expect(source("App.tsx")).toMatch(/const showChanged = [^}]*forgetProposal\(\);[^}]*loadSession\(\)/);
  });

  it("SITE-20: the password form repeats the server's words for a demo", () => {
    expect(signInError(new ApiError("Not available in the demo", 403))).toBe("Not available in the demo");
    expect(signInError(new ApiError("Invalid email or password", 401))).toContain("do not match");
    expect(signInError(new TypeError("Failed to fetch"))).toContain("could not sign you in");
  });
});
