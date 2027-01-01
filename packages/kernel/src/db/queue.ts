/**
 * Writes wait here before they take a database connection (specs/hardening.spec.md §5), so that one
 * company's backlog cannot hold the connections other companies and all reads need.
 */

import type { Pool } from "pg";

/** The server is too busy for this request. Nothing was written, so it is safe to retry. */
export class ServerBusyError extends Error {
  constructor(message = "The server is busy; nothing was changed. Try again shortly", options?: ErrorOptions) {
    super(message, options);
    this.name = "ServerBusyError";
  }
}

export const MAX_WAITING_PER_COMPANY = 20;
export const MAX_WAIT_MS = 10_000;
/** 6 of the 10 connections the server opens. */
const WRITE_SHARE = 0.6;

interface Waiter {
  readonly company: string;
  readonly start: () => void;
}

class WriteQueue {
  private readonly running = new Set<string>();
  /** In arrival order. At most one write per company runs, so a later company may overtake. */
  private waiting: Waiter[] = [];

  constructor(private readonly slots: number) {}

  /** `write` gets the moment its whole wait ends, so that waiting for the lock does not start afresh. */
  async run<T>(company: string, write: (deadline: number) => Promise<T>): Promise<T> {
    const deadline = Date.now() + MAX_WAIT_MS;
    await this.turn(company);
    try {
      return await write(deadline);
    } finally {
      this.running.delete(company);
      this.startNext();
    }
  }

  private turn(company: string): Promise<void> {
    if (this.canStart(company)) {
      this.running.add(company);
      return Promise.resolve();
    }
    if (this.waiting.filter((waiter) => waiter.company === company).length >= MAX_WAITING_PER_COMPANY) {
      return Promise.reject(new ServerBusyError());
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        company,
        start: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((other) => other !== waiter);
        reject(new ServerBusyError());
      }, MAX_WAIT_MS);
      this.waiting.push(waiter);
    });
  }

  private canStart(company: string): boolean {
    return this.running.size < this.slots && !this.running.has(company);
  }

  private startNext(): void {
    this.waiting = this.waiting.filter((waiter) => {
      if (!this.canStart(waiter.company)) {
        return true;
      }
      this.running.add(waiter.company);
      waiter.start();
      return false;
    });
  }
}

const queues = new WeakMap<Pool, WriteQueue>();

export function writeQueueOf(pool: Pool): WriteQueue {
  let queue = queues.get(pool);
  if (queue === undefined) {
    queue = new WriteQueue(Math.max(1, Math.floor(pool.options.max * WRITE_SHARE)));
    queues.set(pool, queue);
  }
  return queue;
}
