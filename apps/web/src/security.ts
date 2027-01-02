/** Security events and password resets in words (specs/assurance.spec.md §7). */
import { inWords } from "./status";

export interface SecurityEventDto {
  readonly id: string;
  readonly at: string;
  readonly action: string;
  /** Whom it is about. */
  readonly email: string;
  /** Who did it, when that is known. */
  readonly actor: string | null;
  /** The agent that did it, or that was created or revoked. */
  readonly agent: string | null;
  readonly address: string | null;
  readonly userAgent: string | null;
  readonly permission: string | null;
  readonly route: string | null;
}

/** A reset of the reader's own password that somebody else made. */
export interface PasswordResetDto {
  readonly id: string;
  readonly at: string;
  readonly by: "link" | "command_line";
  readonly madeBy: string | null;
  readonly confirmed: boolean;
}

const EVENTS: Readonly<Record<string, string>> = {
  login: "Signed in",
  login_failed: "Wrong password",
  login_waiting: "Tried again too soon after a wrong password",
  logout: "Signed out",
  "session_ended:wrong_passwords": "Signed out after five wrong current passwords",
  password_changed: "Changed their password",
  reset_link_created: "Reset link created",
  password_reset: "Password reset with a link",
  password_reset_admin: "Password reset from the server's command line",
  invite_revoked: "Invitation withdrawn",
  "member_role:removed": "Removed from the company",
  company_created: "Company created",
  push_on: "Notifications turned on for a device",
  push_off: "Notifications turned off for a device",
  push_taken_over: "Notifications ended: somebody else signed in on the device",
  agent_created: "Agent created",
  agent_revoked: "Agent revoked",
};
/** These carry a role after the colon. */
const WITH_ROLE: Readonly<Record<string, string>> = { invited: "Invited as", invite_accepted: "Joined as", member_role: "Role set to" };

export function eventInWords({ action, permission, agent }: Pick<SecurityEventDto, "action" | "permission" | "agent">): string {
  if (action === "permission_refused") {
    return permission === null ? "Not allowed" : `Not allowed: ${permission.replaceAll(":", " ").replaceAll("_", " ")}`;
  }
  const [kind = "", detail = ""] = action.split(":");
  const withRole = WITH_ROLE[kind];
  if (withRole !== undefined && EVENTS[action] === undefined) {
    return `${withRole} ${detail}`;
  }
  // An agent's event has its id after the colon, which says nothing to a reader. Its name does.
  const words = EVENTS[action] ?? EVENTS[kind] ?? inWords(action);
  return kind.startsWith("agent_") && agent !== null ? `${words}: ${agent}` : words;
}

/** Whom an event is about, and who did it when that is somebody else. */
export function whoInWords({ action, email, actor, agent }: Pick<SecurityEventDto, "action" | "email" | "actor" | "agent">): string {
  if (agent !== null && !action.startsWith("agent_")) {
    return `Agent ${agent}, for ${email}`;
  }
  return actor === null || actor === email ? email : `${email}, by ${actor}`;
}

const BROWSERS = [
  [/\bEdg(?:A|iOS)?\//, "Edge"],
  [/\bOPR\//, "Opera"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/\b(?:Chrome|CriOS)\//, "Chrome"],
  [/\bVersion\/.*Safari\//, "Safari"],
] as const;
const SYSTEMS = [
  [/\b(?:iPhone|iPad)\b/, "iOS"],
  [/\bAndroid\b/, "Android"],
  [/\bWindows\b/, "Windows"],
  [/\bMac OS X\b/, "macOS"],
  [/\bLinux\b/, "Linux"],
] as const;

/** "Chrome on Windows". The caller chose this text, so what is not recognised is shown as it was sent. */
export function browserInWords(userAgent: string): string {
  const named = (list: typeof BROWSERS | typeof SYSTEMS) => list.find(([pattern]) => pattern.test(userAgent))?.[1];
  const [browser, system] = [named(BROWSERS), named(SYSTEMS)];
  return browser === undefined ? userAgent : system === undefined ? browser : `${browser} on ${system}`;
}

export function resetInWords({ by, madeBy }: Pick<PasswordResetDto, "by" | "madeBy">): string {
  return by === "command_line" ? "From the server's command line" : `With a link made by ${madeBy ?? "an owner"}`;
}
