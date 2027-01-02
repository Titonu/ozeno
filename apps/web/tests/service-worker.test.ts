import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { proposalAddress } from "../src/address";
import { tappedAddress } from "../src/push";

/** The worker's file, run with a stand-in for the browser. */
const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const IDS = { tenantId: "tenant/a", companyId: "50%=b", proposalId: "3f2b8a1e-0c4d-4e5f-8a9b-0c1d2e3f4a5b" };

interface Window {
  readonly focused?: boolean;
  readonly visibilityState?: string;
  readonly focus: () => Promise<void>;
  readonly postMessage: (message: unknown) => void;
}

function start(windows: readonly Window[] = []) {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: [string, NotificationOptions & { renotify?: boolean }][] = [];
  const opened: string[] = [];
  const self = {
    addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
    registration: { showNotification: async (title: string, options: NotificationOptions) => void shown.push([title, options]) },
    clients: { matchAll: async () => windows, openWindow: async (url: string) => void opened.push(url) },
  };
  runInNewContext(source, { self });
  const dispatch = async (name: string, event: object) => {
    const waits: unknown[] = [];
    listeners.get(name)!({ ...event, waitUntil: (work: unknown) => waits.push(work) });
    expect(waits).toHaveLength(1);
    await Promise.all(waits);
  };
  return {
    shown,
    opened,
    push: (data: unknown) => dispatch("push", { data }),
    tap: async (data: unknown) => {
      let closed = false;
      await dispatch("notificationclick", { notification: { data, close: () => (closed = true) } });
      expect(closed).toBe(true);
    },
  };
}
const message = (value: unknown) => ({ json: () => value });
function openWindow(facts: Partial<Window> = {}) {
  const got: unknown[] = [];
  return { got, focus: async () => undefined, postMessage: (said: unknown) => void got.push(said), ...facts };
}

describe("the service worker", () => {
  it("shows what was sent, in the place of an older one of the same company", async () => {
    const worker = start();
    const said = { title: "Ozeno HQ", body: "Helper proposes: Add a contact", ...IDS };
    await worker.push(message(said));
    await worker.push(message({ ...said, proposalId: "x" }));
    await worker.push(message({ ...said, companyId: "other" }));
    expect(worker.shown[0]).toEqual(["Ozeno HQ", { body: said.body, tag: expect.any(String) as unknown, renotify: true, icon: "/icons/ozeno-192.png", data: { address: proposalAddress(IDS) } }]);
    const tags = worker.shown.map(([, { tag }]) => tag);
    expect([tags[0] === tags[1], tags[0] === tags[2]]).toEqual([true, false]);
  });

  it("always shows something, also for a message it cannot read", async () => {
    const worker = start();
    for (const data of [null, message(null), message([]), message("x"), message({ title: 1, body: {} }), { json: () => { throw new SyntaxError("no"); } }]) {
      await worker.push(data);
    }
    expect(worker.shown).toHaveLength(6);
    for (const [title, options] of worker.shown) {
      expect([title, options.body, options.data]).toEqual(["Ozeno", "Something waits for you in Ozeno", { address: "" }]);
    }
  });

  it("opens the proposal in a new window when Ozeno is closed", async () => {
    const worker = start();
    await worker.tap({ address: proposalAddress(IDS) });
    await worker.tap(null);
    expect(worker.opened).toEqual([`/${proposalAddress(IDS)}`, "/"]);
  });

  it("brings the window that is open to the front and sends it there", async () => {
    const [hidden, visible] = [openWindow({ visibilityState: "hidden" }), openWindow({ visibilityState: "visible" })];
    const worker = start([hidden, visible]);
    await worker.tap({ address: proposalAddress(IDS) });
    expect([hidden.got.length, visible.got.length, worker.opened]).toEqual([0, 1, []]);
    expect(tappedAddress(visible.got[0])).toBe(proposalAddress(IDS));
  });

  it("opens a new window when the browser refuses to bring one to the front", async () => {
    const worker = start([openWindow({ focus: async () => { throw new Error("no"); } })]);
    await worker.tap({ address: proposalAddress(IDS) });
    expect(worker.opened).toEqual([`/${proposalAddress(IDS)}`]);
  });
});
