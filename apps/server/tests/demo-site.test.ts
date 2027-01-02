import { describe, expect, it, vi } from "vitest";
import { addressKey, clientAddress, UNKNOWN_ADDRESS } from "../src/site/address.js";
import { AtOnce, Counter, kindOf, LIMITS, PERIOD, TooManyAtOnceError, Undecided } from "../src/site/limits.js";
import { DemoSecretError, isSandboxCompany, newSandboxCompany, parseDemoSecret, sandboxEmail, sandboxOf, sandboxPassword } from "../src/site/sandbox.js";

/** specs/demo-site.spec.md: what needs no database. The routes are in tests/pg/demo-site.test.ts. */

const SECRET = "ab".repeat(32);

describe("a sandbox", () => {
  it("SITE-07: an empty secret leaves demo mode off, and a short or malformed one is refused", () => {
    expect(parseDemoSecret(undefined)).toBeUndefined();
    expect(parseDemoSecret("")).toBeUndefined();
    expect(parseDemoSecret("   ")).toBeUndefined();
    expect(parseDemoSecret(SECRET)?.length).toBe(32);
    expect(parseDemoSecret(` ${SECRET.toUpperCase()}cd `)?.length).toBe(33);
    for (const bad of ["ab".repeat(31), `${SECRET}a`, "zz".repeat(32), "correct horse battery staple correct horse battery staple correct"]) {
      expect(() => parseDemoSecret(bad)).toThrow(DemoSecretError);
    }
    // The message names the setting and never repeats what was given.
    expect(new DemoSecretError().message).not.toContain("zz");
  });

  it("has an id of 16 random characters, and an address for each person that no other sandbox shares", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newSandboxCompany()));
    expect(ids.size).toBe(200);
    expect([...ids].every((id) => /^kr-[a-z0-9]{16}$/.test(id))).toBe(true);
    expect(sandboxEmail("sari", "kr-k7f3q9x2m4t8w1zc")).toBe("sari@k7f3q9x2m4t8w1zc.kayuraya.example");
  });

  it("derives its password from the secret and the company, and from nothing else", () => {
    const secret = parseDemoSecret(SECRET)!;
    const password = sandboxPassword(secret, "kr-k7f3q9x2m4t8w1zc");
    expect(password).toBe(sandboxPassword(secret, "kr-k7f3q9x2m4t8w1zc"));
    expect(password).not.toBe(sandboxPassword(secret, "kr-k7f3q9x2m4t8w1zd"));
    expect(password).not.toBe(sandboxPassword(parseDemoSecret("cd".repeat(32))!, "kr-k7f3q9x2m4t8w1zc"));
    expect(password.length).toBeGreaterThanOrEqual(43);
  });

  it("SITE-04: a session is in a sandbox only with one membership, in the demo tenant, in a company named as sandboxes are", () => {
    const member = (tenantId: string, companyId: string) => ({ tenantId, companyId, role: "owner" as const });
    const session = (...memberships: ReturnType<typeof member>[]) => ({ userId: "u", email: "e", memberships });
    expect(sandboxOf(session(member("demo", "kr-k7f3q9x2m4t8w1zc")))).toBe("kr-k7f3q9x2m4t8w1zc");
    expect(sandboxOf(undefined)).toBeUndefined();
    expect(sandboxOf(session())).toBeUndefined();
    expect(sandboxOf(session(member("demo", "kr-k7f3q9x2m4t8w1zc"), member("demo", "kayu-raya")))).toBeUndefined();
    expect(sandboxOf(session(member("acme", "kr-k7f3q9x2m4t8w1zc")))).toBeUndefined();
    for (const company of ["kayu-raya", "kr-short", "kr-K7F3Q9X2M4T8W1ZC", "kr-k7f3q9x2m4t8w1zc0", "xkr-k7f3q9x2m4t8w1zc"]) {
      expect(isSandboxCompany("demo", company)).toBe(false);
    }
  });
});

describe("the caller's address", () => {
  it("SITE-10: two IPv6 addresses in one /64 are one address, and an IPv4 address written as IPv6 is that IPv4 address", () => {
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(addressKey("2001:db8:1:2::1"));
    expect(addressKey("2001:DB8:0001:0002::1")).toBe(addressKey("2001:db8:1:2::1"));
    expect(addressKey("2001:db8:1:3::1")).not.toBe(addressKey("2001:db8:1:2::1"));
    expect(addressKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(addressKey("::ffff:102:304")).toBe("1.2.3.4");
    expect(addressKey("0:0:0:0:0:ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(addressKey("[2001:db8:1:2::1]")).toBe(addressKey("2001:db8:1:2::1"));
    expect(addressKey("fe80::1%en0")).toBe("fe80:0:0:0::/64");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
  });

  it("gives every caller it cannot read the same address", () => {
    for (const bad of [undefined, "", "not an address", "1.2.3", "1.2.3.4.5", "2001:db8:::1", "203.0.113.7, 198.51.100.1"]) {
      expect(addressKey(bad)).toBe(UNKNOWN_ADDRESS);
    }
  });

  it("SITE-10: reads X-Forwarded-For only as far as the trusted proxies reach, from the right", () => {
    // No proxy is trusted: the header is the caller's own words.
    expect(clientAddress("198.51.100.1", "203.0.113.7", 0)).toBe("198.51.100.1");
    // One proxy: it wrote the last entry, and everything left of it is the caller's own words.
    expect(clientAddress("10.0.0.1", "203.0.113.7", 1)).toBe("203.0.113.7");
    expect(clientAddress("10.0.0.1", "6.6.6.6, 203.0.113.7", 1)).toBe("203.0.113.7");
    expect(clientAddress("10.0.0.1", "6.6.6.6,7.7.7.7 , 203.0.113.7", 1)).toBe("203.0.113.7");
    // Two proxies.
    expect(clientAddress("10.0.0.1", "6.6.6.6, 203.0.113.7, 10.0.0.2", 2)).toBe("203.0.113.7");
    // The proxy wrote nothing: the nearest address known, never one the caller chose further left.
    expect(clientAddress("10.0.0.1", undefined, 1)).toBe("10.0.0.1");
    expect(clientAddress("10.0.0.1", "203.0.113.7", 2)).toBe("203.0.113.7");
    expect(clientAddress("10.0.0.1", "2001:db8:1:2::9", 1)).toBe(addressKey("2001:db8:1:2::1"));
    expect(clientAddress(undefined, undefined, 0)).toBe(UNKNOWN_ADDRESS);
  });
});

describe("the limits", () => {
  const clock = () => {
    let now = 1_000_000;
    return { now: () => now, pass: (ms: number) => (now += ms) };
  };

  it("SITE-09: passes the first requests up to the limit, refuses the next, and starts again when the period ends", () => {
    const time = clock();
    const counter = new Counter(3, PERIOD.minute, 100, time.now);
    expect([counter.take("a"), counter.take("a"), counter.take("a"), counter.take("a")]).toEqual([true, true, true, false]);
    expect(counter.take("b")).toBe(true);
    expect(counter.retryAfter("a")).toBe(60);
    time.pass(59_999);
    expect(counter.take("a")).toBe(false);
    expect(counter.retryAfter("a")).toBe(1);
    time.pass(1);
    expect(counter.take("a")).toBe(true);
  });

  it("SITE-09: a refused request is not counted by take, and is counted by count", () => {
    const time = clock();
    const taken = new Counter(1, PERIOD.forGood, 100, time.now);
    expect([taken.take("a"), taken.take("a"), taken.allows("a")]).toEqual([true, false, false]);
    time.pass(PERIOD.day * 365);
    expect(taken.take("a")).toBe(false);
    const counted = new Counter(2, PERIOD.minute, 100, time.now);
    expect([counted.allows("a"), counted.count("a"), counted.count("a"), counted.allows("a"), counted.count("a")]).toEqual([true, true, true, false, false]);
  });

  it("gives back one that came to nothing", () => {
    const counter = new Counter(1, PERIOD.hour, 100, clock().now);
    counter.count("a");
    counter.giveBack("a");
    counter.giveBack("a");
    counter.giveBack("unknown");
    expect([counter.take("a"), counter.take("a")]).toEqual([true, false]);
  });

  it("SITE-09: lets in no more at once than could still fail, and refuses nobody who does not fail", async () => {
    const counter = new Counter(3, PERIOD.minute, 100, clock().now);
    const undecided = new Undecided(counter);
    const entered: ((failed: boolean) => void)[] = [];
    const outcomes: string[] = [];
    const ask = async () => {
      const decide = await undecided.enter("a");
      outcomes.push(decide === undefined ? "refused" : "let in");
      if (decide !== undefined) {
        entered.push(decide);
      }
    };
    const all = Promise.all(Array.from({ length: 10 }, ask));
    await vi.waitFor(() => expect(outcomes).toHaveLength(3));
    // Two turn out fine, said twice: two more come in, not four.
    for (const decide of entered.slice(0, 2)) {
      decide(false);
      decide(true);
    }
    await vi.waitFor(() => expect(outcomes).toHaveLength(5));
    await Promise.resolve();
    expect([outcomes.length, counter.left("a")]).toEqual([5, 3]);
    // The three now in hand fail: that is the limit, and the five still waiting are refused.
    entered.slice(2).forEach((decide) => decide(true));
    await all;
    expect([outcomes.filter((each) => each === "let in").length, outcomes.filter((each) => each === "refused").length]).toEqual([5, 5]);
    expect(await undecided.enter("a")).toBeUndefined();
    expect(await undecided.enter("b")).toBeTypeOf("function");
  });

  it("holds no more keys than its size: the ones past it share one count", () => {
    const time = clock();
    const counter = new Counter(2, PERIOD.minute, 3, time.now);
    expect(["a", "b", "c"].map((key) => counter.take(key))).toEqual([true, true, true]);
    expect([counter.take("d"), counter.take("e"), counter.take("f")]).toEqual([true, true, false]);
    // A key that has its own count keeps it.
    expect(counter.take("a")).toBe(true);
    // Once old keys have run out, there is room again.
    time.pass(PERIOD.minute);
    expect(counter.take("f")).toBe(true);
  });

  it("has the numbers of the spec", () => {
    expect(LIMITS).toMatchObject({ claimsPerHour: 10, claimsPerDay: 30, startTriesPerMinute: 10, unknownCredentialsPerMinute: 30, switchesPerHour: 30, atOnce: 6, waiting: 20, waitMs: 10_000, writesInAll: 600, readsPerMinute: 120, agents: 3, addresses: 10_000, sandboxes: 5_000 });
  });

  it("SITE-09: a seventh request at once waits and is answered, in the order it came", async () => {
    const atOnce = new AtOnce(6, 20, 10_000);
    const release: (() => void)[] = [];
    const order: number[] = [];
    const work = (n: number) =>
      atOnce.run("box", async () => {
        await new Promise<void>((resolve) => release.push(resolve));
        order.push(n);
        return n;
      });
    const all = Array.from({ length: 8 }, (_, n) => work(n));
    await Promise.resolve();
    expect(release).toHaveLength(6);
    // Another sandbox does not wait for this one.
    expect(await atOnce.run("other", () => Promise.resolve("ran"))).toBe("ran");
    release[0]!();
    await vi.waitFor(() => expect(release).toHaveLength(7));
    release.slice(1).forEach((free) => free());
    await vi.waitFor(() => expect(release).toHaveLength(8));
    release[7]!();
    expect(await Promise.all(all)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(order.slice(-2)).toEqual([6, 7]);
  });

  it("SITE-09: refuses the one past those waiting, and the one that waited too long", async () => {
    vi.useFakeTimers();
    try {
      const atOnce = new AtOnce(1, 2, 10_000);
      let free = (): void => undefined;
      const held = atOnce.run("box", () => new Promise<void>((resolve) => (free = resolve)));
      const waiting = [atOnce.run("box", () => Promise.resolve("first")), atOnce.run("box", () => Promise.resolve("second"))];
      const refusals = waiting.map((each) => each.catch((error: unknown) => error));
      await expect(atOnce.run("box", () => Promise.resolve("third"))).rejects.toBeInstanceOf(TooManyAtOnceError);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await Promise.all(refusals)).toEqual([expect.any(TooManyAtOnceError), expect.any(TooManyAtOnceError)]);
      free();
      await held;
      // Nothing is left behind: the place is free again.
      expect(await atOnce.run("box", () => Promise.resolve("after"))).toBe("after");
    } finally {
      vi.useRealTimers();
    }
  });

  it("SITE-09: keeps its place when the work fails", async () => {
    const atOnce = new AtOnce(1, 0, 10);
    await expect(atOnce.run("box", () => Promise.reject(new Error("broke")))).rejects.toThrow("broke");
    expect(await atOnce.run("box", () => Promise.resolve("after"))).toBe("after");
  });

  it("SITE-09: knows a write from a read, and counts the demo routes and signing out as neither", () => {
    const writes = [
      "/api/v1/actions/crm.contact.create",
      "/api/v1/proposals",
      "/api/v1/proposals/p1/approve",
      "/api/v1/proposals/p1/reject",
      "/api/v1/proposals/p1/withdraw",
      "/api/v1/records/invoice/i1/notes",
      "/api/v1/agents",
      "/api/v1/agents/a1/revoke",
      "/api/v1/settings/purchasing",
    ];
    expect(writes.map((path) => kindOf("POST", path))).toEqual(writes.map(() => "write"));
    // The same paths read are reads, and so is a report, which is asked with POST.
    expect(writes.map((path) => kindOf("GET", path))).toEqual(writes.map(() => "read"));
    expect(["/api/v1/reports", "/api/v1/auth/me", "/api/v1/lists/invoices"].map((path) => kindOf("POST", path))).toEqual(["read", "read", "read"]);
    expect(kindOf("GET", "/api/v1/workspace")).toBe("read");
    for (const [method, path] of [["GET", "/api/v1/demo"], ["POST", "/api/v1/demo/start"], ["POST", "/api/v1/demo/switch"], ["POST", "/api/v1/auth/logout"]] as const) {
      expect(kindOf(method, path)).toBe("neither");
    }
  });
});
