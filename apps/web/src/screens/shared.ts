import type { DashboardData } from "../api";

export interface ScreenProps {
  readonly data: DashboardData;
  readonly can: (permission: string) => boolean;
  readonly busy: boolean;
  /** Runs an action, reloads the data, then shows `done`. `posts` adds the Posted seal to that message. */
  readonly run: (done: string, action: () => Promise<unknown>, posts?: boolean) => void;
}

export interface Message {
  readonly state?: "posted" | "stopped";
  readonly title: string;
  readonly detail?: string;
}

/** A moment in the reader's own time zone, such as "2 Jan 2027, 09:14". */
export function moment(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}
