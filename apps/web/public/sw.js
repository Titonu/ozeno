/*
 * The service worker. It shows a notification and opens the proposal when the person taps it, and nothing else:
 * it answers no page request and keeps nothing (specs/phone.spec.md section 6).
 */
const text = (value) => (typeof value === "string" && value !== "" ? value : undefined);

/** The proposal's address, written as src/address.ts writes it, or nothing. The app checks it again. */
function addressOf(said) {
  const ids = [said.tenantId, said.companyId, said.proposalId].map(text);
  return ids.includes(undefined) ? "" : `#proposal=${ids.map(encodeURIComponent).join("/")}`;
}

self.addEventListener("push", (event) => {
  let said = {};
  try {
    said = event.data.json() ?? {};
  } catch {
    // A browser may end a subscription that shows nothing, so something is always said.
  }
  event.waitUntil(
    self.registration.showNotification(text(said.title) ?? "Ozeno", {
      body: text(said.body) ?? "Something waits for you in Ozeno",
      // A newer one of the same company takes the place of the older one.
      tag: JSON.stringify([said.tenantId, said.companyId]),
      renotify: true,
      icon: "/icons/ozeno-192.png",
      data: { address: addressOf(said) },
    }),
  );
});

async function open(address) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const shown = windows.find((one) => one.focused) ?? windows.find((one) => one.visibilityState === "visible") ?? windows[0];
  if (shown !== undefined) {
    try {
      await shown.focus();
      shown.postMessage({ kind: "open-proposal", address });
      return;
    } catch {
      // The browser did not let it come to the front. A new window does.
    }
  }
  await self.clients.openWindow(`/${address}`);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(open(text(event.notification.data?.address) ?? ""));
});
