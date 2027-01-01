import type { DashboardData } from "../api";

export interface ScreenProps {
  readonly data: DashboardData;
  readonly can: (permission: string) => boolean;
  readonly busy: boolean;
  /** Runs an action, reloads the data, then shows `done`. `posts` adds the Posted seal to that message. */
  readonly run: (done: string, action: () => Promise<unknown>, posts?: boolean) => void;
}
