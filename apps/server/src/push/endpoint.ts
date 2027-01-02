/** Which addresses the server may send a notification to (specs/phone.spec.md §6). Checked when a device is added and before every send. */

/** The push services of Chrome and most others, Safari, Firefox and Edge: the name itself or a name under it. */
const PUSH_HOSTS = ["fcm.googleapis.com", "push.apple.com", "updates.push.services.mozilla.com", "notify.windows.com"];
export const MAX_ENDPOINT = 2048;

/** The parsed address, or undefined when Ozeno does not send there. */
export function pushEndpoint(text: string): URL | undefined {
  // The database takes printable ASCII only. A parser drops tabs and line breaks, so the text would not be the address.
  if (text.length > MAX_ENDPOINT || !/^https:\/\/[\x21-\x7E]+$/.test(text) || !URL.canParse(text)) {
    return undefined;
  }
  const url = new URL(text);
  const plain = url.protocol === "https:" && url.username === "" && url.password === "" && url.port === "";
  return plain && PUSH_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`)) ? url : undefined;
}
