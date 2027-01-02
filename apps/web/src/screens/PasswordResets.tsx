import { useState } from "react";
import type { Loaded } from "../loading";
import { ACTION_UNCERTAIN, errorText } from "../errors";
import { resetInWords, type PasswordResetDto } from "../security";
import { Notice } from "../ui/Notice";
import { useLoaded } from "../useLoading";
import { moment } from "./shared";

/** Resets of the reader's own password that somebody else made, newest first. */
export type ReadResets = () => Promise<readonly PasswordResetDto[]>;

/** Shown above every page after such a reset, until the person says they have seen it. */
export function ResetNotice({ notices, confirm }: { readonly notices: readonly PasswordResetDto[]; readonly confirm: (upTo: string) => Promise<unknown> }) {
  const [seen, setSeen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const onConfirm = async (upTo: string) => {
    try {
      await confirm(upTo);
      setSeen(true);
    } catch (error) {
      setFailure(errorText(error, ACTION_UNCERTAIN));
    }
  };
  return <ResetNoticeView unseen={seen ? [] : notices} failure={failure} onConfirm={(upTo) => void onConfirm(upTo)} />;
}

/** `unseen` is newest first. */
export function ResetNoticeView({ unseen, failure, onConfirm }: { readonly unseen: readonly PasswordResetDto[]; readonly failure: string | null; readonly onConfirm: (upTo: string) => void }) {
  const [newest] = unseen;
  if (newest === undefined) {
    return null;
  }
  const made = unseen.map((reset) => `${moment(reset.at)}: ${resetInWords(reset).replace(/^./, (first) => first.toLowerCase())}.`).join(" ");
  return (
    <>
      <Notice
        state="attention"
        title="Somebody else reset your password"
        detail={`${made} If you did not ask for this, tell whoever runs your Ozeno. Your account panel keeps the list.`}
        action={{ label: "I have seen this", onClick: () => onConfirm(newest.id) }}
      />
      {failure !== null && <Notice state="stopped" title={failure} />}
    </>
  );
}

/** In the account panel: every one of the last 400 days, confirmed or not. */
export function ResetList({ read }: { readonly read: ReadResets }) {
  return <ResetListView state={useLoaded(read, []).state} />;
}

export function ResetListView({ state }: { readonly state: Loaded<readonly PasswordResetDto[]> }) {
  if (state.status === "loading") {
    return null;
  }
  return (
    <div className="oz-resets">
      <span>Password resets by others</span>
      {state.status === "failed" ? (
        <small className="oz-muted">Could not be loaded. Reload the page to try again.</small>
      ) : state.value.length === 0 ? (
        <small className="oz-muted">None in the last 400 days</small>
      ) : (
        <ul>
          {state.value.map((reset) => (
            <li key={reset.id}>
              <small>
                {moment(reset.at)}. {resetInWords(reset)}
              </small>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
