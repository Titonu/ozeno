import { ApiError } from "./api";

export const UNREACHABLE = "Ozeno could not be reached. Try again in a moment.";
/** The request may have arrived before the connection broke, so "try again" could do it twice. */
export const ACTION_UNCERTAIN = "Ozeno did not answer, so this may or may not have been saved. Reload the page and check before you try again.";

/** The server's own words when it answered, else `noAnswer`. Browser errors such as "Failed to fetch" are never shown. */
export function errorText(err: unknown, noAnswer: string): string {
  return err instanceof ApiError ? err.message : noAnswer;
}
