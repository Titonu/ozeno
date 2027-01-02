/**
 * Notifications on this device (specs/phone.spec.md §6). The browser and the server are handed in, which is what
 * makes the rules testable without either.
 */
import { readProposalAddress } from "./address";
import { browserInWords } from "./security";

/** The company a request is about, whichever one is on screen when the answer comes. */
export interface PushScope {
  readonly tenantId: string;
  readonly companyId: string;
}

export interface PushDeviceDto {
  readonly id: string;
  readonly name: string;
  readonly addedAt: string;
}

export type PushStatusDto =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly publicKey: string;
      /** This browser's row for the company, when it is on. */
      readonly thisDevice: string | null;
      readonly others: readonly PushDeviceDto[];
    };

export interface NewPushDevice {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly name: string;
}

export interface PushServer {
  readonly status: (scope: PushScope, endpoint?: string) => Promise<PushStatusDto>;
  readonly add: (scope: PushScope, device: NewPushDevice) => Promise<unknown>;
  readonly signOut: (endpoint: string) => Promise<unknown>;
}

export interface BrowserSubscription {
  readonly endpoint: string;
  /** The server key it was made for. Null when the browser does not say. */
  readonly serverKey: string | null;
  readonly p256dh: string;
  readonly auth: string;
  readonly end: () => Promise<unknown>;
}

export interface PushBrowser {
  readonly facts: () => BrowserFacts;
  readonly subscription: () => Promise<BrowserSubscription | null>;
  readonly ask: () => Promise<NotificationPermission>;
  readonly subscribe: (publicKey: string) => Promise<BrowserSubscription>;
  /** The address this browser was last turned on with, for when it has replaced it. */
  readonly remembered: () => string | null;
  readonly remember: (endpoint: string | null) => void;
}

/* ---- Where it can work ---- */

export interface BrowserFacts {
  readonly secure: boolean;
  readonly userAgent: string;
  readonly touchPoints: number;
  /** Opened from the home screen. */
  readonly installed: boolean;
  /** Has service workers, push messages and notifications. */
  readonly able: boolean;
  readonly permission: NotificationPermission;
}

export type Obstacle = "https" | "home-screen" | "unsupported" | "blocked";

/** An iPad says that it is a Mac. No Mac has a touch screen. */
const appleTouch = ({ userAgent, touchPoints }: Pick<BrowserFacts, "userAgent" | "touchPoints">): "iPhone" | "iPad" | null =>
  userAgent.includes("iPhone") ? "iPhone" : userAgent.includes("iPad") || (userAgent.includes("Macintosh") && touchPoints > 1) ? "iPad" : null;

export function obstacleOf(facts: BrowserFacts): Obstacle | null {
  if (!facts.secure) {
    return "https";
  }
  if (!facts.able) {
    return appleTouch(facts) !== null && !facts.installed ? "home-screen" : "unsupported";
  }
  return facts.permission === "denied" ? "blocked" : null;
}

/** "iPhone, Safari": how the person tells their devices apart. */
export function deviceName(facts: Pick<BrowserFacts, "userAgent" | "touchPoints">): string {
  const { userAgent } = facts;
  const [browser, system] = browserInWords(userAgent).split(" on ");
  const apple = appleTouch(facts);
  const device =
    apple ??
    (userAgent.includes("Android") ? (userAgent.includes("Mobile") ? "Android phone" : "Android tablet") : userAgent.includes("CrOS") ? "Chromebook" : system === "macOS" ? "Mac" : (system ?? "Computer"));
  // An app on an iPhone's home screen does not name its browser, and then the whole text comes back.
  const named = browser === undefined || browser === userAgent ? (apple === null ? undefined : "home screen") : browser;
  return named === undefined ? device : `${device}, ${named}`;
}

/* ---- What the person sees and does ---- */

/**
 * Tells the server which browser this is and asks what is on. An address the browser has replaced, or one made for
 * another server key, would never ring again, so its rows are removed and the switch shows off. Where the install
 * has switched notifications off, the browser's subscription ends too.
 */
export async function readStatus(browser: PushBrowser, server: PushServer, scope: PushScope): Promise<PushStatusDto> {
  const held = await browser.subscription().catch(() => null);
  const last = browser.remembered();
  if (last !== null && last !== held?.endpoint) {
    await server.signOut(last);
  }
  browser.remember(held?.endpoint ?? null);
  const status = await server.status(scope, held?.endpoint);
  if (held === null || (status.enabled && (held.serverKey === null || held.serverKey === status.publicKey))) {
    return status;
  }
  // Only the browser can end it at the push service, where the old key would otherwise go on working.
  await server.signOut(held.endpoint);
  await held.end();
  browser.remember(null);
  return status.enabled ? { ...status, thisDevice: null } : status;
}

/** Somebody without a company is told nothing. Whoever used this browser before them no longer is either. */
export async function endForNobody(browser: PushBrowser, server: PushServer): Promise<void> {
  const endpoint = (await browser.subscription())?.endpoint ?? browser.remembered();
  if (endpoint !== null) {
    await server.signOut(endpoint);
  }
}

/** `refused`: the server does not send to this browser's push service. */
export type TurnedOn = "on" | "not-allowed" | "refused";

const SUBSCRIBING_WAITS_MS = 30_000;

/** A browser whose push service is out of reach may never answer. */
async function inTime<T>(work: Promise<T>, waitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, refuse) => (timer = setTimeout(() => refuse(new Error("The browser did not answer")), waitMs)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Call it straight from the click: a browser asks its question only then. */
export async function turnOn(browser: PushBrowser, server: PushServer, scope: PushScope, publicKey: string, isRefusal: (error: unknown) => boolean, waitMs = SUBSCRIBING_WAITS_MS): Promise<TurnedOn> {
  if ((await browser.ask()) !== "granted") {
    return "not-allowed";
  }
  const held = await browser.subscription();
  const made = held === null ? await inTime(browser.subscribe(publicKey), waitMs) : undefined;
  const { endpoint, p256dh, auth, end } = made ?? held!;
  try {
    await server.add(scope, { endpoint, p256dh, auth, name: deviceName(browser.facts()) });
  } catch (error) {
    const refused = isRefusal(error);
    // One that was there before is kept: another company may use it.
    if (refused || made !== undefined) {
      await end().catch(() => undefined);
    }
    if (refused) {
      return "refused";
    }
    throw error;
  }
  browser.remember(endpoint);
  return "on";
}

const SIGN_OUT_WAITS_MS = 3_000;

/** Ends notifications on this browser, for every company. It never fails and never holds up signing out for long. */
export async function endOnSignOut(browser: PushBrowser, server: PushServer, waitMs = SIGN_OUT_WAITS_MS): Promise<void> {
  const ending = async () => {
    const held = await browser.subscription();
    const endpoint = held?.endpoint ?? browser.remembered();
    await Promise.allSettled([held?.end(), endpoint === null ? undefined : server.signOut(endpoint)]);
    browser.remember(null);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([ending().catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, waitMs)))]);
  clearTimeout(timer);
}

/** The address a tapped notification asks an open window to go to. Anything else a message holds is nothing. */
export function tappedAddress(message: unknown): string | null {
  if (typeof message !== "object" || message === null || !("kind" in message) || message.kind !== "open-proposal" || !("address" in message) || typeof message.address !== "string") {
    return null;
  }
  const read = readProposalAddress(message.address);
  return read === null || read === "broken" ? null : message.address;
}

/* ---- The real browser ---- */

const ENDPOINT = "oz-push-endpoint";
const LATER = "oz-push-later";

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function store(key: string, value: string | null): void {
  try {
    if (value === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, value);
    }
  } catch {
    // Storage is blocked: it is forgotten when the page is reloaded.
  }
}

/** "Not now", remembered on this device. */
export const offerPutOff = (): boolean => stored(LATER) !== null;
export const putOffOffer = (): void => store(LATER, "yes");

function base64url(bytes: ArrayBuffer | null): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes ?? new ArrayBuffer(0))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

const asHeld = (subscription: PushSubscription): BrowserSubscription => ({
  endpoint: subscription.endpoint,
  serverKey: subscription.options.applicationServerKey === null ? null : base64url(subscription.options.applicationServerKey),
  p256dh: base64url(subscription.getKey("p256dh")),
  auth: base64url(subscription.getKey("auth")),
  end: () => subscription.unsubscribe(),
});

const able = (): boolean => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

export const thisBrowser: PushBrowser = {
  facts: () => ({
    secure: window.isSecureContext,
    userAgent: navigator.userAgent,
    touchPoints: navigator.maxTouchPoints,
    installed: window.matchMedia("(display-mode: standalone)").matches,
    able: able(),
    permission: able() ? Notification.permission : "default",
  }),
  subscription: async () => {
    const subscription = able() ? await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() : null;
    return subscription === null || subscription === undefined ? null : asHeld(subscription);
  },
  ask: () => Notification.requestPermission(),
  subscribe: async (publicKey) => {
    await navigator.serviceWorker.register("/sw.js");
    // A worker that is still being installed cannot be subscribed.
    const { pushManager } = await navigator.serviceWorker.ready;
    return asHeld(await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey }));
  },
  remembered: () => stored(ENDPOINT),
  remember: (endpoint) => store(ENDPOINT, endpoint),
};
