import { Button } from "./Button";
import { StateShape, type State } from "./StateMark";

/** What happened, then what to do. Without a state it is a plain message. */
export function Notice({ state, title, detail, onDismiss }: { readonly state?: State; readonly title: string; readonly detail?: string; readonly onDismiss?: () => void }) {
  return (
    <div className={`oz-notice oz-notice--${state ?? "plain"}`} role={state === "stopped" ? "alert" : "status"}>
      {state !== undefined && <StateShape state={state} />}
      <div className="oz-notice-text">
        <strong>{title}</strong>
        {detail !== undefined && <p>{detail}</p>}
      </div>
      {onDismiss !== undefined && <Button onClick={onDismiss}>Dismiss</Button>}
    </div>
  );
}
