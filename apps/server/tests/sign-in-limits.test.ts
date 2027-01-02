import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Pool } from "pg";
import { ServerBusyError } from "@ozeno/kernel/db";
import { signIn } from "../src/auth.js";
import { callerOf, type Caller } from "../src/caller.js";
import { HashGate, passwordHashes } from "../src/hash-gate.js";
import { hashNewPassword } from "../src/password.js";

const caller: Caller = { address: "203.0.113.5", limited: true, userAgent: "test" };

/** Work that ends when told to. */
function held() {
  let finish = (): void => undefined;
  const done = new Promise<void>((resolve) => (finish = resolve));
  const work = vi.fn(() => done);
  return { work, finish: () => finish() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("I-ASR-07: waiting and limited attempts cost no hash, and few hashes run at once", () => {
  it("computes no hash while the database says to wait, and one otherwise", async () => {
    const hashes = vi.spyOn(passwordHashes, "run");
    const answers: unknown[] = [];
    const client = { query: (text: string) => Promise.resolve({ rows: text.startsWith("SELECT retry_after") || text.startsWith("SELECT user_id") ? [answers.shift()] : [] }), release: () => undefined };
    const pool = { connect: () => Promise.resolve(client) } as unknown as Pool;

    answers.push({ retry_after: 7, salt: null, params: null });
    expect(await signIn(pool, "a@x.test", "whatever it is", caller)).toEqual({ retryAfter: 7 });
    expect(hashes).not.toHaveBeenCalled();

    answers.push({ retry_after: null, salt: Buffer.alloc(16), params: "scrypt:32768:8:3" }, { user_id: null, retry_after: 2 });
    expect(await signIn(pool, "a@x.test", "whatever it is", caller)).toEqual({ retryAfter: 2 });
    expect(hashes).toHaveBeenCalledExactlyOnceWith("203.0.113.5", expect.any(Function));
  });

  it("refuses a fifth hash, and a second from one address, after five seconds", async () => {
    vi.useFakeTimers();
    for (const [running, next] of [[["a", "b", "c", "d"], "e"], [["a"], "a"], [[undefined, undefined, undefined, undefined], undefined]] as const) {
      const gate = new HashGate(4, 5_000);
      const first = running.map((address) => {
        const one = held();
        return { ...one, result: gate.run(address, one.work) };
      });
      expect(first.every(({ work }) => work.mock.calls.length === 1)).toBe(true);
      const late = held();
      const refused = expect(gate.run(next, late.work)).rejects.toBeInstanceOf(ServerBusyError);
      await vi.advanceTimersByTimeAsync(4_999);
      const inTime = held();
      const waited = gate.run(next, inTime.work);
      await vi.advanceTimersByTimeAsync(1);
      await refused;
      expect(late.work).not.toHaveBeenCalled();
      first[0]!.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(inTime.work).toHaveBeenCalledTimes(1);
      inTime.finish();
      first.forEach(({ finish }) => finish());
      await Promise.all([waited, ...first.map(({ result }) => result)]);
    }
  });

  it("holds new passwords to the same four at once and five seconds as sign-ins", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = ["a", "b", "c", "d"].map((address) => {
      const one = held();
      return { ...one, result: passwordHashes.run(address, one.work) };
    });
    expect(first.every(({ work }) => work.mock.calls.length === 1)).toBe(true);
    let refused: unknown;
    const made = hashNewPassword("correct horse battery").catch((error: unknown) => (refused = error));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(refused).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await made;
    expect(refused).toBeInstanceOf(ServerBusyError);
    first.forEach(({ finish }) => finish());
    await Promise.all(first.map(({ result }) => result));
  });

  it("passes over a caller whose address is busy, and gives the place back after a failure", async () => {
    const gate = new HashGate(2, 1_000);
    const [one, two, same, other] = [held(), held(), held(), held()];
    const results = [gate.run("a", one.work), gate.run("b", two.work), gate.run("a", same.work), gate.run("c", other.work)];
    two.finish();
    await results[1];
    await vi.waitFor(() => expect(other.work).toHaveBeenCalled());
    expect(same.work).not.toHaveBeenCalled();
    one.finish();
    await vi.waitFor(() => expect(same.work).toHaveBeenCalled());
    same.finish();
    other.finish();
    await Promise.all(results);
    await expect(gate.run("a", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await gate.run("a", () => Promise.resolve("again"))).toBe("again");
  });
});

describe("I-ASR-06: whose address counts", () => {
  async function seen(remoteAddress: string | undefined, forwarded: string | undefined, trusted: number): Promise<Caller> {
    let found: Caller | undefined;
    const app = new Hono();
    app.get("/", (c) => {
      found = callerOf(c, trusted);
      return c.text("ok");
    });
    await app.request("/", { headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded } }, { incoming: { socket: { remoteAddress } } });
    return found!;
  }

  it.each([
    ["203.0.113.5", "198.51.100.1", 0, "203.0.113.5", true],
    ["172.18.0.1", "198.51.100.1", 0, "172.18.0.1", false],
    ["172.18.0.1", "9.9.9.9, 198.51.100.1", 1, "198.51.100.1", true],
    ["172.18.0.1", "9.9.9.9, 198.51.100.1, 10.0.0.2", 2, "198.51.100.1", true],
    ["::ffff:172.18.0.1", undefined, 0, "172.18.0.1", false],
    ["::ffff:203.0.113.5", undefined, 0, "203.0.113.5", true],
    ["::1", undefined, 0, "0:0:0:0::/64", false],
    ["fd12:3456::1", undefined, 0, "fd12:3456:0:0::/64", false],
    ["fe80::1%eth0", undefined, 0, "fe80:0:0:0::/64", false],
    ["2001:db8:1:2:3::4", undefined, 0, "2001:db8:1:2::/64", true],
    ["172.32.0.1", undefined, 0, "172.32.0.1", true],
    [undefined, undefined, 0, "unknown", true],
  ] as const)("%s with X-Forwarded-For %s and %i trusted is %s (limited: %s)", async (remote, forwarded, trusted, address, limited) => {
    expect(await seen(remote, forwarded, trusted)).toMatchObject({ address, limited });
  });
});
