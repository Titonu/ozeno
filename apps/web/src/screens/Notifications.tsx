import { useState } from "react";
import type { Obstacle } from "../push";
import { Button } from "../ui/Button";
import { Choice } from "../ui/Choice";
import type { PushControl } from "../usePush";

const SWITCH = { off: "Off", on: "On" } as const;

/** Why it cannot work here, and what the person can do about it. */
const REASONS: Readonly<Record<Obstacle, string>> = {
  https: "Notifications need HTTPS.",
  "home-screen": "First add Ozeno to your home screen: tap Share, then “Add to Home Screen”. Open it from there and turn notifications on.",
  blocked: "Notifications from Ozeno are blocked. Allow them for this site in the settings of your browser or device, then reload the page.",
  unsupported: "This browser's notification service is not supported.",
};

/** In the account panel: this device on or off for one company, and the person's other devices for it. */
export function NotificationSettings({ push, companyName }: { readonly push: PushControl; readonly companyName: string }) {
  const { obstacle, on, others, busy, failure } = push;
  return (
    <div className="oz-devices">
      <div className="oz-pref">
        <span aria-hidden="true">Notifications on this device</span>
        <small className="oz-muted">When a proposal waits in {companyName}</small>
        {obstacle !== null && !on ? (
          <small>{REASONS[obstacle]}</small>
        ) : (
          <Choice label="Notifications on this device" options={SWITCH} value={on ? "on" : "off"} disabled={busy} onChange={(next) => (next === "on" ? push.turnOn() : push.turnOff())} />
        )}
        {failure !== null && <small role="alert">{failure}</small>}
      </div>
      {others.length > 0 && (
        <div className="oz-resets">
          <span>Your other devices</span>
          <ul>
            {others.map(({ id, name, addedAt }) => (
              <li key={id}>
                <small>
                  {name}, added {new Date(addedAt).toLocaleDateString("en-GB", { dateStyle: "medium" })}
                </small>
                <Button kind="link" stop disabled={busy} aria-label={`Remove ${name}`} onClick={() => push.remove(id)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** One line on Approvals for a person whose notifications are off on this device, until they say "Not now". */
export function NotificationOffer({ push, phone }: { readonly push: PushControl; readonly phone: boolean }) {
  const [asked, setAsked] = useState(false);
  const { obstacle, on, offered, busy, failure } = push;
  // On an iPhone there is something to do about it. Anywhere else an offer that cannot work is no offer.
  if (on || !offered || (obstacle !== null && obstacle !== "home-screen" && !asked)) {
    return null;
  }
  const said = failure ?? (asked && obstacle !== null ? REASONS[obstacle] : null);
  return (
    <div className="oz-offer">
      <span role="status">{said ?? `Get told on this ${phone ? "phone" : "device"} when a proposal waits`}</span>
      <div className="oz-actions">
        {(obstacle === null || said === null) && (
          <Button
            disabled={busy}
            onClick={() => {
              setAsked(true);
              if (obstacle === null) {
                push.turnOn();
              }
            }}
          >
            Turn on
          </Button>
        )}
        <Button onClick={push.putOff}>Not now</Button>
      </div>
    </div>
  );
}
