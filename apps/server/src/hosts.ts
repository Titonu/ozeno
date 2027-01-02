/** Which host names and origins Ozeno answers to (specs/assurance.spec.md §5). */

export class HostSettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostSettingError";
  }
}

/** The address people open, as an origin. Undefined when the setting is missing or empty. */
export function parsePublicOrigin(raw: string | undefined): string | undefined {
  const text = raw?.trim() ?? "";
  if (text === "") {
    return undefined;
  }
  const url = URL.canParse(text) ? new URL(text) : undefined;
  // Only an origin, with or without the slash at its end: a path, a login or a query would silently not count.
  if (url === undefined || !/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`) {
    throw new HostSettingError("OZENO_PUBLIC_ORIGIN must be the address people open and nothing after it, e.g. https://ozeno.example.com");
  }
  return url.origin;
}

/** Further host names, separated by commas or spaces. A port does not matter and is left out. */
export function parseAllowedHosts(raw: string | undefined): readonly string[] {
  return (raw ?? "")
    .split(/[\s,]+/)
    .filter((name) => name !== "")
    .map((name) => {
      const url = URL.canParse(`http://${name}`) ? new URL(`http://${name}`) : undefined;
      if (url === undefined || url.href !== `http://${url.host}/` || name.endsWith("/") || name.includes("*")) {
        throw new HostSettingError("OZENO_ALLOWED_HOSTS must be host names separated by commas, e.g. ozeno,erp.internal");
      }
      return url.hostname;
    });
}

/** A name that only this machine can mean. A page elsewhere cannot make a browser send it to Ozeno under its own name. */
const isLoopback = (hostname: string): boolean => hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);

export interface HostRules {
  /** Whether a request for this address is answered at all. */
  readonly answers: (url: URL) => boolean;
  /** The server's own origins for a request to this address. The origin of an outside name counts only when it is the configured one. */
  readonly own: (url: URL) => readonly string[];
  /** Whether a request to this address may come from the cross-origin caller, a local development server. */
  readonly trustsCors: (url: URL) => boolean;
}

/** Without a public origin every name is answered and the request's own origin is believed. */
export function hostRules(publicOrigin: string | undefined, allowedHosts: readonly string[] = []): HostRules {
  if (publicOrigin === undefined) {
    return { answers: () => true, own: (url) => [url.origin], trustsCors: () => true };
  }
  const names = new Set([new URL(publicOrigin).hostname, ...allowedHosts]);
  return {
    answers: ({ hostname }) => names.has(hostname) || isLoopback(hostname),
    own: ({ hostname, origin }) => (isLoopback(hostname) ? [origin, publicOrigin] : [publicOrigin]),
    trustsCors: ({ hostname }) => isLoopback(hostname),
  };
}

const ONE_MINUTE = 60_000;

/** Reports refused hosts, at most one line a minute, so that a flood of them cannot fill the log. */
export function refusedHostLog(log: (line: string) => void, now: () => number = Date.now): (hostname: string, requestId: string) => void {
  let quietUntil = -Infinity;
  let unreported = 0;
  return (hostname, requestId) => {
    if (now() < quietUntil) {
      unreported++;
      return;
    }
    log(JSON.stringify({ time: new Date(now()).toISOString(), requestId, event: "host refused", host: hostname.slice(0, 253), alsoRefused: unreported }));
    quietUntil = now() + ONE_MINUTE;
    unreported = 0;
  };
}
