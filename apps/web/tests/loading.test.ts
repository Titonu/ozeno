import { describe, expect, it } from "vitest";
import { createList, createLoader, type ListState, type Loaded, type Page, type PageRequest } from "../src/loading";

/** Lets the handlers of settled promises run. */
const settle = () => new Promise<void>((done) => setImmediate(done));

interface Ask<Q, T> {
  readonly query: Q;
  readonly page: PageRequest;
  readonly answer: (value: T) => Promise<void>;
  readonly fail: (error: unknown) => Promise<void>;
}

/** A fake read whose answers a test gives by hand, in any order. */
function byHand<Q, T>() {
  const asks: Ask<Q, T>[] = [];
  const read = (query: Q, page: PageRequest) =>
    new Promise<T>((resolve, reject) => {
      asks.push({
        query,
        page,
        answer: (value) => {
          resolve(value);
          return settle();
        },
        fail: (error) => {
          reject(error instanceof Error ? error : new Error(String(error)));
          return settle();
        },
      });
    });
  const ask = (index: number) => asks[index]!;
  return { asks, ask, read };
}

const rows = (prefix: string, count: number, from = 0) => Array.from({ length: count }, (_, at) => `${prefix}${from + at}`);

function loader() {
  const source = byHand<null, string>();
  const seen: Loaded<string>[] = [];
  const made = createLoader(
    () => source.read(null, { limit: 0 }),
    (state) => seen.push(state),
  );
  return { ...source, seen, made, last: () => seen.at(-1) };
}

function list<Total = never>() {
  const source = byHand<string, Page<string, Total>>();
  const seen: ListState<string, string, Total>[] = [];
  const made = createList<string, string, Total>(source.read, (state) => seen.push(state));
  return { ...source, seen, made, last: () => seen.at(-1)! };
}

describe("a section", () => {
  it("is loading, then ready", async () => {
    const section = loader();
    section.made.load();
    expect(section.last()).toEqual({ status: "loading" });
    await section.ask(0).answer("one");
    expect(section.last()).toEqual({ status: "ready", value: "one", reloading: false });
  });

  it("keeps the old value while it reloads", async () => {
    const section = loader();
    section.made.load();
    await section.ask(0).answer("one");
    section.made.load();
    expect(section.last()).toEqual({ status: "ready", value: "one", reloading: true });
    await section.ask(1).answer("two");
    expect(section.last()).toEqual({ status: "ready", value: "two", reloading: false });
  });

  it("fails, drops the old value, and can be tried again", async () => {
    const section = loader();
    section.made.load();
    await section.ask(0).answer("one");
    section.made.load();
    await section.ask(1).fail("no");
    expect(section.last()).toMatchObject({ status: "failed" });
    expect(section.last()).not.toHaveProperty("value");
    section.made.load();
    expect(section.last()).toEqual({ status: "loading" });
    await section.ask(2).answer("two");
    expect(section.last()).toMatchObject({ value: "two" });
  });

  it("reports a read that throws at once", async () => {
    const seen: Loaded<string>[] = [];
    createLoader<string>(
      () => {
        throw new Error("no");
      },
      (state) => seen.push(state),
    ).load();
    await settle();
    expect(seen.at(-1)).toMatchObject({ status: "failed" });
  });

  it.each(["answer", "fail"] as const)("drops a late %s", async (late) => {
    const section = loader();
    section.made.load();
    section.made.load();
    await section.ask(1).answer("new");
    const count = section.seen.length;
    await section.ask(0)[late]("old");
    expect(section.seen).toHaveLength(count);
    expect(section.last()).toMatchObject({ value: "new" });
  });

  it("reports nothing after it is disposed", async () => {
    const section = loader();
    section.made.load();
    section.made.dispose();
    await section.ask(0).answer("one");
    section.made.load();
    expect(section.seen).toEqual([{ status: "loading" }]);
    expect(section.asks).toHaveLength(1);
  });
});

describe("a long list", () => {
  it("shows 50 rows, and adds 50 more", async () => {
    const names = list<number>();
    names.made.load("a");
    expect(names.last()).toMatchObject({ rows: [], loaded: false, loading: true, query: "a" });
    expect(names.ask(0).page).toEqual({ limit: 50 });
    await names.ask(0).answer({ rows: rows("r", 50), nextCursor: "c1", total: 7 });
    expect(names.last()).toMatchObject({ hasMore: true, loaded: true, loading: false, total: 7 });
    names.made.more();
    expect(names.last()).toMatchObject({ loadingMore: true });
    expect(names.ask(1).page).toEqual({ limit: 50, cursor: "c1" });
    await names.ask(1).answer({ rows: rows("r", 10, 50) });
    expect(names.last().rows).toEqual(rows("r", 60));
    expect(names.last()).toMatchObject({ hasMore: false, loadingMore: false, total: 7 });
    names.made.more();
    expect(names.asks).toHaveLength(2);
  });

  it("asks for one next page at a time", async () => {
    const names = list();
    names.made.load("a");
    names.made.more();
    await names.ask(0).answer({ rows: rows("r", 50), nextCursor: "c1" });
    names.made.more();
    names.made.more();
    expect(names.asks).toHaveLength(2);
  });

  it.each([
    [0, 50],
    [12, 50],
    [50, 50],
    [80, 80],
    [100, 100],
    [130, 100],
  ])("reloads %i shown rows as one request of %i", async (count, limit) => {
    const names = list();
    names.made.load("a");
    await names.ask(0).answer({ rows: rows("r", Math.min(count, 50)), ...(count > 50 ? { nextCursor: "c" } : {}) });
    for (let have = 50; have < count; have += 50) {
      names.made.more();
      await names.ask(names.asks.length - 1).answer({ rows: rows("r", Math.min(50, count - have), have), ...(count > have + 50 ? { nextCursor: "c" } : {}) });
    }
    expect(names.last().rows).toHaveLength(count);
    const before = names.asks.length;
    names.made.reload();
    expect(names.asks).toHaveLength(before + 1);
    expect(names.ask(before)).toMatchObject({ query: "a", page: { limit } });
    expect(names.ask(before).page).not.toHaveProperty("cursor");
    expect(names.last()).toMatchObject({ loading: true });
    expect(names.last().rows).toHaveLength(count);
  });

  it("keeps the rows when the next page fails, and repeats it on try again", async () => {
    const names = list();
    names.made.load("a");
    await names.ask(0).answer({ rows: rows("r", 50), nextCursor: "c1" });
    names.made.more();
    await names.ask(1).fail("no");
    expect(names.last()).toMatchObject({ loadingMore: false, hasMore: true, failed: { during: "more" } });
    expect(names.last().rows).toHaveLength(50);
    names.made.retry();
    expect(names.ask(2).page).toEqual({ limit: 50, cursor: "c1" });
    expect(names.last().failed).toBeUndefined();
    await names.ask(2).answer({ rows: rows("r", 1, 50) });
    expect(names.last().rows).toHaveLength(51);
  });

  it("drops the rows when a reload fails, and asks for as many on try again", async () => {
    const names = list();
    names.made.load("a");
    await names.ask(0).answer({ rows: rows("r", 50), nextCursor: "c1" });
    names.made.more();
    await names.ask(1).answer({ rows: rows("r", 30, 50) });
    names.made.reload();
    await names.ask(2).fail("no");
    expect(names.last()).toMatchObject({ rows: [], loaded: false, loading: false, hasMore: false, failed: { during: "load" } });
    names.made.retry();
    expect(names.ask(3).page).toEqual({ limit: 80 });
  });

  it("repeats a failed first load", async () => {
    const names = list();
    names.made.load("a");
    await names.ask(0).fail("no");
    names.made.retry();
    expect(names.ask(1)).toMatchObject({ query: "a", page: { limit: 50 } });
  });

  it.each(["answer", "fail"] as const)("shows the newest search when an older one is late to %s", async (late) => {
    const names = list();
    names.made.load("ab");
    names.made.load("abc");
    await names.ask(1).answer({ rows: ["abc0"] });
    const count = names.seen.length;
    await (late === "answer" ? names.ask(0).answer({ rows: ["ab0"], nextCursor: "x" }) : names.ask(0).fail("no"));
    expect(names.seen).toHaveLength(count);
    expect(names.last()).toMatchObject({ rows: ["abc0"], query: "abc", hasMore: false, failed: undefined });
  });

  it.each(["load", "reload"] as const)("drops a next page that answers after a %s", async (after) => {
    for (const late of ["answer", "fail"] as const) {
      const names = list();
      names.made.load("a");
      await names.ask(0).answer({ rows: rows("a", 50), nextCursor: "c1" });
      names.made.more();
      if (after === "load") names.made.load("b");
      else names.made.reload();
      expect(names.last().loadingMore).toBe(false);
      await names.ask(2).answer({ rows: ["new"] });
      const count = names.seen.length;
      await (late === "answer" ? names.ask(1).answer({ rows: ["old"], nextCursor: "c2" }) : names.ask(1).fail("no"));
      expect(names.seen).toHaveLength(count);
      expect(names.last()).toMatchObject({ rows: ["new"], hasMore: false, failed: undefined });
    }
  });

  it("drops a reload overtaken by a new query", async () => {
    const names = list();
    names.made.load("a");
    await names.ask(0).answer({ rows: ["a0"] });
    names.made.reload();
    names.made.load("b");
    expect(names.last().rows).toEqual([]);
    await names.ask(1).answer({ rows: ["a0", "a1"] });
    expect(names.last()).toMatchObject({ rows: [], loading: true, query: "b" });
  });

  /** Every order in which `count` things can happen. */
  const orders = (count: number): number[][] =>
    count === 0 ? [[]] : orders(count - 1).flatMap((order) => Array.from({ length: count }, (_, at) => [...order.slice(0, at), count - 1, ...order.slice(at)]));

  it("never shows rows of an older load, whatever order the answers arrive in", async () => {
    for (const order of orders(5)) {
      for (const failing of [-1, 0, 1, 2, 3]) {
        const names = list();
        names.made.load("a");
        await names.ask(0).answer({ rows: ["a-first"], nextCursor: "c" });
        names.made.more(); // 1
        names.made.reload(); // 2
        names.made.load("b"); // 3
        names.made.load("c"); // 4
        names.made.reload(); // 5, the newest
        for (const index of order) {
          const ask = names.ask(index + 1);
          await (index === failing ? ask.fail("no") : ask.answer({ rows: [`answer-${index + 1}`] }));
          const shown = names.last();
          expect(shown.query).toBe("c");
          expect(shown.failed).toBeUndefined();
          expect([[], ["answer-5"]]).toContainEqual(shown.rows);
        }
        expect(names.last()).toMatchObject({ rows: ["answer-5"], loading: false });
      }
    }
  });

  it("reports nothing after it is disposed, and asks for nothing more", async () => {
    const names = list();
    names.made.load("a");
    names.made.dispose();
    await names.ask(0).answer({ rows: ["a0"], nextCursor: "c" });
    names.made.more();
    names.made.reload();
    names.made.retry();
    names.made.load("b");
    expect(names.seen).toHaveLength(1);
    expect(names.asks).toHaveLength(1);
  });
});
