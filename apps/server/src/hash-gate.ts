import { ServerBusyError } from "@ozeno/kernel/db";

interface Waiter {
  readonly address: string | undefined;
  readonly start: () => void;
}

/**
 * Lets few password hashes be computed at once, because each takes a processor and 32 MB for a while
 * (specs/assurance.spec.md §6). At most one per address, so one caller cannot take every place. Others
 * wait in the order they came; one whose address is busy is passed over.
 */
export class HashGate {
  private running = 0;
  private readonly addresses = new Set<string>();
  private readonly waiting: Waiter[] = [];

  constructor(
    private readonly atOnce: number,
    private readonly waitMs: number,
  ) {}

  /** Throws ServerBusyError, answered as 503, when no place came free in time. */
  async run<T>(address: string | undefined, work: () => Promise<T>): Promise<T> {
    if (this.free(address)) {
      this.take(address);
    } else {
      await this.turn(address);
    }
    try {
      return await work();
    } finally {
      this.running -= 1;
      if (address !== undefined) {
        this.addresses.delete(address);
      }
      this.startNext();
    }
  }

  private free(address: string | undefined): boolean {
    return this.running < this.atOnce && (address === undefined || !this.addresses.has(address));
  }

  private take(address: string | undefined): void {
    this.running += 1;
    if (address !== undefined) {
      this.addresses.add(address);
    }
  }

  private turn(address: string | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(waiter), 1);
        reject(new ServerBusyError());
      }, this.waitMs);
      const waiter: Waiter = {
        address,
        start: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      this.waiting.push(waiter);
    });
  }

  /** The place is taken here and not by the one woken, so that nobody slips in between. */
  private startNext(): void {
    const next = this.waiting.findIndex(({ address }) => this.free(address));
    if (next !== -1) {
      const [waiter] = this.waiting.splice(next, 1);
      this.take(waiter!.address);
      waiter!.start();
    }
  }
}

/** Every password hash of this process goes through here. */
export const passwordHashes = new HashGate(4, 5_000);
