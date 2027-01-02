/**
 * The limits of the public demo site (specs/demo-site.spec.md §9), counted in the memory of the one
 * server process. A restart forgets them, which the spec accepts for a site that resets every night.
 */

export const LIMITS = {
  claimsPerHour: 10,
  claimsPerDay: 30,
  startTriesPerMinute: 10,
  unknownCredentialsPerMinute: 30,
  switchesPerHour: 30,
  atOnce: 6,
  waiting: 20,
  waitMs: 10_000,
  writesInAll: 600,
  readsPerMinute: 120,
  agents: 3,
  addresses: 10_000,
  sandboxes: 5_000,
} as const;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const PERIOD = { minute: MINUTE, hour: HOUR, day: 24 * HOUR, forGood: Number.POSITIVE_INFINITY } as const;

/** Every key past the store's size shares this entry, so a flood of keys cannot grow the store. */
const SHARED = "*";

export type Clock = () => number;

/**
 * Counts per key in a period that starts with the key's first count. The first `limit` counts pass.
 */
export class Counter {
  private readonly entries = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly periodMs: number,
    private readonly maxKeys: number,
    private readonly now: Clock,
  ) {}

  private entryOf(key: string, create: boolean): { start: number; count: number } | undefined {
    const now = this.now();
    const found = this.entries.get(key);
    if (found !== undefined) {
      if (now - found.start < this.periodMs) {
        return found;
      }
      this.entries.delete(key);
    }
    if (!create) {
      return undefined;
    }
    if (this.entries.size >= this.maxKeys) {
      for (const [other, entry] of this.entries) {
        if (now - entry.start >= this.periodMs) {
          this.entries.delete(other);
        }
      }
      if (this.entries.size >= this.maxKeys && key !== SHARED) {
        return this.entryOf(SHARED, true);
      }
    }
    const made = { start: now, count: 0 };
    this.entries.set(key, made);
    return made;
  }

  /** Seconds until the key's period ends, at least one. */
  retryAfter(key: string): number {
    const entry = this.entryOf(key, false) ?? this.entryOf(SHARED, false);
    return entry === undefined || !Number.isFinite(this.periodMs) ? 1 : Math.max(1, Math.ceil((entry.start + this.periodMs - this.now()) / 1000));
  }

  /** How many more would still pass. Counts nothing. */
  left(key: string): number {
    const entry = this.entryOf(key, false) ?? (this.entries.size >= this.maxKeys ? this.entryOf(SHARED, false) : undefined);
    return entry === undefined ? this.limit : Math.max(0, this.limit - entry.count);
  }

  /** True when one more would still pass. Counts nothing. */
  allows(key: string): boolean {
    return this.left(key) > 0;
  }

  /** Counts one, and says whether it passes. */
  count(key: string): boolean {
    const entry = this.entryOf(key, true)!;
    entry.count += 1;
    return entry.count <= this.limit;
  }

  /** Takes back one that was counted and came to nothing. */
  giveBack(key: string): void {
    const entry = this.entryOf(key, false) ?? this.entryOf(SHARED, false);
    if (entry !== undefined && entry.count > 0) {
      entry.count -= 1;
    }
  }

  /** Counts one only when it passes. */
  take(key: string): boolean {
    if (!this.allows(key)) {
      return false;
    }
    return this.count(key);
  }
}

/** Raised when a request waited its turn for too long, or too many were waiting already. */
export class TooManyAtOnceError extends Error {
  constructor() {
    super("Too many requests at once. Try again in a moment");
    this.name = "TooManyAtOnceError";
  }
}

/**
 * At most `limit` pieces of work per key run at once. Up to `waiting` more wait their turn, each for at
 * most `waitMs`, in the order they came.
 */
export class AtOnce {
  private readonly running = new Map<string, number>();
  private readonly queues = new Map<string, { start: () => void; timer: ReturnType<typeof setTimeout> }[]>();

  constructor(
    private readonly limit: number,
    private readonly waiting: number,
    private readonly waitMs: number,
  ) {}

  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    if ((this.running.get(key) ?? 0) >= this.limit) {
      await this.wait(key);
    } else {
      this.running.set(key, (this.running.get(key) ?? 0) + 1);
    }
    try {
      return await work();
    } finally {
      this.done(key);
    }
  }

  private wait(key: string): Promise<void> {
    const queue = this.queues.get(key) ?? [];
    this.queues.set(key, queue);
    if (queue.length >= this.waiting) {
      return Promise.reject(new TooManyAtOnceError());
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        start: resolve,
        timer: setTimeout(() => {
          queue.splice(queue.indexOf(waiter), 1);
          reject(new TooManyAtOnceError());
        }, this.waitMs),
      };
      queue.push(waiter);
    });
  }

  /** The place of the one that finished goes to the one who waited longest, or is given up. */
  private done(key: string): void {
    const next = this.queues.get(key)?.shift();
    if (next !== undefined) {
      clearTimeout(next.timer);
      next.start();
      return;
    }
    this.queues.delete(key);
    const left = (this.running.get(key) ?? 1) - 1;
    if (left <= 0) {
      this.running.delete(key);
    } else {
      this.running.set(key, left);
    }
  }
}

/**
 * Counts failures that are only known after the work has begun, such as a cookie the database does not
 * know. No more are let in at once than could still fail within the limit; the rest wait for an outcome.
 * So requests sent at the same moment cannot pass together, and callers who do not fail are not refused.
 */
export class Undecided {
  private readonly pending = new Map<string, number>();
  private readonly queues = new Map<string, (() => void)[]>();

  constructor(private readonly failures: Counter) {}

  /** Nothing when the limit is reached. Otherwise what to call, once, with whether it failed; later calls do nothing. */
  async enter(key: string): Promise<((failed: boolean) => void) | undefined> {
    for (;;) {
      const left = this.failures.left(key);
      if (left === 0) {
        return undefined;
      }
      const pending = this.pending.get(key) ?? 0;
      if (pending < left) {
        this.pending.set(key, pending + 1);
        let decided = false;
        return (failed) => {
          if (!decided) {
            decided = true;
            this.decide(key, failed);
          }
        };
      }
      await new Promise<void>((resolve) => {
        const queue = this.queues.get(key) ?? [];
        this.queues.set(key, queue);
        queue.push(resolve);
      });
    }
  }

  private decide(key: string, failed: boolean): void {
    if (failed) {
      this.failures.count(key);
    }
    const pending = (this.pending.get(key) ?? 1) - 1;
    if (pending === 0) {
      this.pending.delete(key);
    } else {
      this.pending.set(key, pending);
    }
    // Whoever is woken looks again. At the limit everyone is, to be refused.
    const queue = this.queues.get(key) ?? [];
    const woken = queue.splice(0, this.failures.allows(key) ? Math.max(1, this.failures.left(key) - pending) : queue.length);
    if (queue.length === 0) {
      this.queues.delete(key);
    }
    woken.forEach((wake) => wake());
  }
}

export type RequestKind = "write" | "read" | "neither";

const WRITES: readonly RegExp[] = [
  /^\/api\/v1\/actions\/[^/]+$/,
  /^\/api\/v1\/proposals$/,
  /^\/api\/v1\/proposals\/[^/]+\/(approve|reject|withdraw)$/,
  /^\/api\/v1\/records\/[^/]+\/[^/]+\/notes(\/[^/]+\/remove)?$/,
  /^\/api\/v1\/agents$/,
  /^\/api\/v1\/agents\/[^/]+\/revoke$/,
  /^\/api\/v1\/settings\/purchasing$/,
];
const NEITHER: readonly RegExp[] = [/^\/api\/v1\/demo(\/|$)/, /^\/api\/v1\/auth\/logout$/];

/**
 * What a request under `/api` counts as. The demo routes and signing out count as neither, so a full
 * sandbox can still be left, switched in and replaced.
 */
export function kindOf(method: string, path: string): RequestKind {
  if (NEITHER.some((pattern) => pattern.test(path))) {
    return "neither";
  }
  return method === "POST" && WRITES.some((pattern) => pattern.test(path)) ? "write" : "read";
}
