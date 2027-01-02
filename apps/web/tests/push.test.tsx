import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { deviceName, endForNobody, endOnSignOut, obstacleOf, readStatus, tappedAddress, turnOn, type BrowserFacts, type BrowserSubscription, type PushBrowser, type PushServer, type PushStatusDto } from "../src/push";
import { NotificationOffer, NotificationSettings } from "../src/screens/Notifications";
import type { PushControl } from "../src/usePush";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const IPHONE_APP = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const EDGE = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const SCOPE = { tenantId: "t", companyId: "c" };
const facts = (over: Partial<BrowserFacts> = {}): BrowserFacts => ({ secure: true, userAgent: ANDROID, touchPoints: 5, installed: false, able: true, permission: "default", ...over });

describe("where notifications can work", () => {
  it("names the one thing that is in the way", () => {
    expect(obstacleOf(facts())).toBeNull();
    expect(obstacleOf(facts({ secure: false, able: false }))).toBe("https");
    expect(obstacleOf(facts({ userAgent: IPHONE, able: false }))).toBe("home-screen");
    expect(obstacleOf(facts({ userAgent: MAC, touchPoints: 5, able: false }))).toBe("home-screen");
    expect(obstacleOf(facts({ userAgent: IPHONE_APP, installed: true, able: false }))).toBe("unsupported");
    expect(obstacleOf(facts({ userAgent: MAC, touchPoints: 0, able: false }))).toBe("unsupported");
    expect(obstacleOf(facts({ permission: "denied" }))).toBe("blocked");
  });

  it("gives a device a short name", () => {
    const name = (userAgent: string, touchPoints = 0) => deviceName({ userAgent, touchPoints });
    expect([name(IPHONE, 5), name(IPHONE_APP, 5), name(MAC), name(MAC, 5), name(ANDROID, 5), name(EDGE), name("")]).toEqual([
      "iPhone, Safari",
      "iPhone, home screen",
      "Mac, Safari",
      "iPad, Safari",
      "Android phone, Chrome",
      "Windows, Edge",
      "Computer",
    ]);
    expect(name("x".repeat(500))).toBe("Computer");
  });
});

/** A browser and a server that write down what they are asked. */
function world(over: { held?: string | null; heldKey?: string | null; last?: string | null; permission?: NotificationPermission; enabled?: boolean; add?: () => Promise<unknown>; signOut?: () => Promise<unknown> } = {}) {
  const calls: string[] = [];
  let held = over.held ?? null;
  let last = over.last ?? null;
  const subscription = (endpoint: string, serverKey: string | null): BrowserSubscription => ({
    endpoint,
    serverKey,
    p256dh: "p",
    auth: "a",
    end: async () => {
      calls.push(`end ${endpoint}`);
      held = null;
    },
  });
  const browser: PushBrowser = {
    facts: () => facts(),
    subscription: async () => (held === null ? null : subscription(held, over.heldKey === undefined ? "key" : over.heldKey)),
    ask: async () => over.permission ?? "granted",
    subscribe: async (key) => {
      calls.push(`subscribe ${key}`);
      held = "new";
      return subscription("new", key);
    },
    remembered: () => last,
    remember: (endpoint) => (last = endpoint),
  };
  const server: PushServer = {
    status: async (scope, endpoint) => {
      calls.push(`status ${scope.companyId} ${endpoint ?? "-"}`);
      return over.enabled === false ? { enabled: false } : { enabled: true, publicKey: "key", thisDevice: endpoint === undefined ? null : "row", others: [] };
    },
    add: async (_, device) => {
      calls.push(`add ${device.endpoint} ${device.name}`);
      return over.add?.();
    },
    signOut: async (endpoint) => {
      calls.push(`sign-out ${endpoint}`);
      return over.signOut?.();
    },
  };
  return { browser, server, calls, last: () => last, held: () => held };
}
const on = (status: PushStatusDto) => status.enabled && status.thisDevice !== null;

describe("the truth about this device", () => {
  it("sends the browser's endpoint and believes the server", async () => {
    const { browser, server, calls, last } = world({ held: "mine", last: "mine" });
    expect(on(await readStatus(browser, server, SCOPE))).toBe(true);
    expect([calls, last()]).toEqual([["status c mine"], "mine"]);
  });

  it("removes the rows of an endpoint the browser replaced or lost", async () => {
    const replaced = world({ held: "newer", last: "older" });
    await readStatus(replaced.browser, replaced.server, SCOPE);
    expect([replaced.calls, replaced.last()]).toEqual([["sign-out older", "status c newer"], "newer"]);
    const lost = world({ last: "older" });
    expect(on(await readStatus(lost.browser, lost.server, SCOPE))).toBe(false);
    expect([lost.calls, lost.last()]).toEqual([["sign-out older", "status c -"], null]);
  });

  it("shows off and ends a subscription made for another server key", async () => {
    const { browser, server, calls, held } = world({ held: "mine", heldKey: "old key", last: "mine" });
    expect(on(await readStatus(browser, server, SCOPE))).toBe(false);
    expect([calls, held()]).toEqual([["status c mine", "sign-out mine", "end mine"], null]);
    const silent = world({ held: "mine", heldKey: null, last: "mine" });
    expect(on(await readStatus(silent.browser, silent.server, SCOPE))).toBe(true);
  });
});

describe("an install that has switched notifications off, and a person in no company", () => {
  it("ends the browser's own subscription, which only the browser can", async () => {
    const { browser, server, calls, held, last } = world({ held: "mine", last: "mine", enabled: false });
    expect(await readStatus(browser, server, SCOPE)).toEqual({ enabled: false });
    expect([calls, held(), last()]).toEqual([["status c mine", "sign-out mine", "end mine"], null, null]);
  });

  it("removes the rows of whoever used this browser before", async () => {
    const { browser, server, calls } = world({ held: "mine" });
    await endForNobody(browser, server);
    const none = world();
    await endForNobody(none.browser, none.server);
    expect([calls, none.calls]).toEqual([["sign-out mine"], []]);
  });
});

describe("turning it on", () => {
  const never = () => false;

  it("asks first, and does nothing without a yes", async () => {
    for (const permission of ["denied", "default"] as const) {
      const { browser, server, calls } = world({ permission });
      expect(await turnOn(browser, server, SCOPE, "key", never)).toBe("not-allowed");
      expect(calls).toEqual([]);
    }
  });

  it("uses the subscription the browser has, for another company", async () => {
    const fresh = world();
    expect(await turnOn(fresh.browser, fresh.server, SCOPE, "key", never)).toBe("on");
    expect([fresh.calls, fresh.last()]).toEqual([["subscribe key", "add new Android phone, Chrome"], "new"]);
    const again = world({ held: "mine" });
    expect(await turnOn(again.browser, again.server, SCOPE, "key", never)).toBe("on");
    expect(again.calls).toEqual(["add mine Android phone, Chrome"]);
  });

  it("gives up on a browser that never answers", async () => {
    const { browser, server, calls } = world();
    const silent: PushBrowser = { ...browser, subscribe: () => new Promise(() => undefined) };
    await expect(turnOn(silent, server, SCOPE, "key", never, 20)).rejects.toThrow("did not answer");
    expect(calls).toEqual([]);
  });

  it("ends the subscription it just made when the server does not take it", async () => {
    const add = () => Promise.reject(new Error("no"));
    const refused = world({ add });
    expect(await turnOn(refused.browser, refused.server, SCOPE, "key", () => true)).toBe("refused");
    expect([refused.held(), refused.last()]).toEqual([null, null]);
    const broken = world({ add });
    await expect(turnOn(broken.browser, broken.server, SCOPE, "key", never)).rejects.toThrow("no");
    expect(broken.held()).toBeNull();
    // The one that was there rings for another company.
    const kept = world({ held: "mine", add });
    await expect(turnOn(kept.browser, kept.server, SCOPE, "key", never)).rejects.toThrow("no");
    expect(kept.held()).toBe("mine");
  });
});

describe("signing out", () => {
  it("ends the subscription and every row of it", async () => {
    const { browser, server, calls, last } = world({ held: "mine", last: "mine" });
    await endOnSignOut(browser, server);
    expect([[...calls].sort(), last()]).toEqual([["end mine", "sign-out mine"], null]);
    const none = world();
    await endOnSignOut(none.browser, none.server);
    expect(none.calls).toEqual([]);
  });

  it("is never stopped or held up by it", async () => {
    const failing = world({ held: "mine", signOut: () => Promise.reject(new Error("no")) });
    await endOnSignOut(failing.browser, failing.server);
    expect(failing.held()).toBeNull();
    const hanging = world({ held: "mine", signOut: () => new Promise(() => undefined) });
    const from = Date.now();
    await endOnSignOut(hanging.browser, hanging.server, 50);
    expect(Date.now() - from).toBeLessThan(1_000);
  });
});

describe("I-PHONE-12: a tapped notification goes only to a proposal", () => {
  it("takes the address of a proposal and nothing else", () => {
    const address = "#proposal=t/c/3f2b8a1e-0c4d-4e5f-8a9b-0c1d2e3f4a5b";
    expect(tappedAddress({ kind: "open-proposal", address })).toBe(address);
    for (const message of [null, "x", {}, { kind: "other", address }, { kind: "open-proposal" }, { kind: "open-proposal", address: "" }, { kind: "open-proposal", address: "#reset=abc" }, { kind: "open-proposal", address: "#proposal=t/c/x" }, { kind: "open-proposal", address: "https://evil.example/" }]) {
      expect(tappedAddress(message)).toBeNull();
    }
  });
});

describe("what the person sees", () => {
  const none = () => undefined;
  const control = (over: Partial<PushControl> = {}): PushControl => ({ obstacle: null, on: false, others: [], offered: true, busy: false, failure: null, turnOn: none, turnOff: none, remove: none, putOff: none, ...over });
  const settings = (over: Partial<PushControl> = {}) => renderToStaticMarkup(<NotificationSettings push={control(over)} companyName="Ozeno HQ" />);
  const offer = (over: Partial<PushControl> = {}, phone = true) => renderToStaticMarkup(<NotificationOffer push={control(over)} phone={phone} />);

  it("has a switch for the company, and the other devices with their day", () => {
    const shown = settings({ on: true, others: [{ id: "1", name: "iPhone, Safari", addedAt: "2027-01-02T08:00:00.000Z" }] });
    expect(shown).toContain("When a proposal waits in Ozeno HQ");
    expect(shown).toMatch(/checked=""\/>On/);
    expect(shown).toContain("iPhone, Safari, added 2 Jan 2027");
    expect(shown).toContain('aria-label="Remove iPhone, Safari"');
    expect(settings()).toMatch(/checked=""\/>Off/);
    expect(settings()).not.toContain("other devices");
  });

  it("puts the reason in the place of the switch", () => {
    const words = { https: "Notifications need HTTPS", "home-screen": "Add to Home Screen", blocked: "Allow them", unsupported: "notification service is not supported" } as const;
    for (const [obstacle, text] of Object.entries(words) as [keyof typeof words, string][]) {
      const shown = settings({ obstacle });
      expect([shown.includes(text), shown.includes('type="radio"')]).toEqual([true, false]);
    }
  });

  it("offers it on Approvals once, where it can work", () => {
    expect(offer()).toContain("Get told on this phone when a proposal waits");
    expect(offer({}, false)).toContain("Get told on this device");
    expect(offer()).toMatch(/Turn on<\/button>.*Not now<\/button>/);
    expect(offer({ obstacle: "home-screen" })).toContain("Turn on");
    for (const hidden of [{ on: true }, { offered: false }, { obstacle: "https" }, { obstacle: "blocked" }, { obstacle: "unsupported" }] as const) {
      expect(offer(hidden)).toBe("");
    }
  });

  it("uses neither of the two colours that say what is true and what is proposed", () => {
    expect(settings({ on: true }) + offer()).not.toMatch(/oz-notice--(posted|proposed)|truth|agent/);
  });
});
