import type { MeResponse, Role } from "./api";

/** The public demo site in the web app (specs/demo-site.spec.md §8): its five people, and the words for its reset. */

export const PEOPLE = {
  sari: { name: "Sari Wijaya", role: "owner", does: "Sees everything, and decides what the assistant proposes." },
  budi: { name: "Budi Santoso", role: "accountant", does: "Posts invoices and bills, records payments and closes months." },
  dewi: { name: "Dewi Lestari", role: "sales", does: "Follows deals, and turns them into orders and invoices." },
  agus: { name: "Agus Prasetyo", role: "warehouse", does: "Receives and delivers goods, and looks after the stock." },
  rina: { name: "Rina Hartono", role: "viewer", does: "Reads the books and the orders, and changes nothing." },
} as const satisfies Readonly<Record<string, { readonly name: string; readonly role: Role; readonly does: string }>>;

export type PersonKey = keyof typeof PEOPLE;
export const PERSON_KEYS = Object.keys(PEOPLE) as readonly PersonKey[];

/** The server's own rule for a session in a demo company: one membership, in a company named as they are. */
export function demoPerson(me: MeResponse | null): PersonKey | null {
  const [only, ...more] = me?.memberships ?? [];
  if (me === null || only === undefined || more.length > 0 || only.tenantId !== "demo" || !/^kr-[a-z0-9]{16}$/.test(only.companyId)) {
    return null;
  }
  const name = me.user.email.split("@")[0] ?? "";
  return PERSON_KEYS.find((key) => key === name) ?? null;
}

/** "5 h 12 min", "12 min", or "less than a minute". */
export function timeLeft(resetsAt: string, now: number): string {
  const minutes = Math.floor((Date.parse(resetsAt) - now) / 60_000);
  if (!(minutes >= 1)) {
    return "less than a minute";
  }
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % 60} min`;
}

/** "07:00 on Sunday", in the reader's own time, or in `timeZone`. */
export function resetMoment(resetsAt: string, timeZone?: string): string {
  const at = new Date(resetsAt);
  const zone = timeZone === undefined ? {} : { timeZone };
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...zone });
  return `${time} on ${at.toLocaleDateString("en-GB", { weekday: "long", ...zone })}`;
}
