/**
 * What the requests know together and the pages show (specs/demo-site.spec.md §8): whether one waits to be
 * sent again, whether the demo company is full, and which session they belong to. Only the public demo site
 * asks to wait, is ever full, or changes session while a page is open.
 */

export interface Traffic {
  /** A request was told to wait and will be sent again by itself. */
  readonly waiting: boolean;
  /** The demo company takes no more changes. */
  readonly full: boolean;
}

/** A longer wait than this is said at once instead. */
const MOST_SECONDS = 60;
export const MOST_TRIES = 3;
/** How long a change of session waits for requests that are on their way. */
const SETTLE_MS = 5_000;
const CHANNEL = "ozeno-demo-session";

let state: Traffic = { waiting: false, full: false };
let session = 0;
let changing: Promise<void> | null = null;
/** Every save from its start to its end, also while it waits. */
const saves = new Set<object>();
/** Requests the server has not answered yet. */
const unanswered = new Set<Promise<unknown>>();
const pauses = new Set<() => void>();
const listeners = new Set<() => void>();
const thisTab = `${Date.now()}-${Math.random()}`;

function set(next: Traffic): void {
  if (next.waiting !== state.waiting || next.full !== state.full) {
    state = next;
    listeners.forEach((listener) => listener());
  }
}

export const traffic = (): Traffic => state;

export function onTraffic(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const setFull = (full: boolean): void => set({ ...state, full });

/** Which session a request was sent in. */
export const currentSession = (): number => session;

/** Another person's session is open now: nothing of the last one is sent any more, and nobody waits for it. */
function nextSession(): void {
  session += 1;
  [...pauses].forEach((end) => end());
}

/** The change of session that is under way, to wait for. Asked and acted on in one go, so that none starts in between. */
export const changeUnderWay = (): Promise<void> | null => changing;

/** Follows one save, so that a change of session can say that it may be lost. */
export async function following<T>(isSave: boolean, work: () => Promise<T>): Promise<T> {
  const mark = {};
  if (isSave) {
    saves.add(mark);
  }
  try {
    return await work();
  } finally {
    saves.delete(mark);
  }
}

/** One request on its way to the server. */
export async function onItsWay<T>(request: Promise<T>): Promise<T> {
  unanswered.add(request);
  try {
    return await request;
  } finally {
    unanswered.delete(request);
  }
}

/**
 * Opens another session while pages are open. Requests on their way are given a moment to end, and later
 * ones wait, so that none is refused or recorded under the wrong person. `refused` tells an answer that says
 * the session stayed as it was from a broken connection, after which nobody knows.
 * Answers whether a save of the last person was not finished.
 */
export async function changingSession(work: () => Promise<unknown>, refused: (error: unknown) => boolean): Promise<{ readonly unfinished: boolean }> {
  let over = (): void => undefined;
  changing = new Promise((resolve) => (over = resolve));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.allSettled([...unanswered]), new Promise((resolve) => (timer = setTimeout(resolve, SETTLE_MS)))]);
    await work();
    const unfinished = saves.size > 0;
    nextSession();
    tellOtherTabs();
    return { unfinished };
  } catch (error) {
    if (!refused(error)) {
      nextSession();
      tellOtherTabs();
    }
    throw error;
  } finally {
    clearTimeout(timer);
    changing = null;
    over();
  }
}

/** The tabs of a browser share one session, so the others have to follow. */
function tellOtherTabs(): void {
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(thisTab);
    channel.close();
  }
}

/** Calls `follow` when another tab of this browser opened another session. */
export function onOtherTab(follow: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") {
    return () => undefined;
  }
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data !== thisTab) {
      nextSession();
      follow();
    }
  };
  return () => channel.close();
}

/** The seconds to wait before the same request may be sent again. Nothing when it should not be. */
export function secondsToWait(res: Response): number | undefined {
  const text = res.status === 429 ? (res.headers.get("retry-after") ?? "") : "";
  const seconds = /^[0-9]{1,6}$/.test(text) ? Number(text) : Number.NaN;
  return seconds >= 1 && seconds <= MOST_SECONDS ? seconds : undefined;
}

/** Waits, or ends at once when the session changes. */
export async function pause(seconds: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      pauses.delete(end);
      set({ ...state, waiting: pauses.size > 0 });
      resolve();
    };
    const timer = setTimeout(end, seconds * 1000);
    pauses.add(end);
    set({ ...state, waiting: true });
  });
}
