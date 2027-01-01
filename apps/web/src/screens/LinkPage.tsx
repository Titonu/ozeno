import { useEffect, useState, type FormEvent } from "react";
import { acceptInvitation, inspectInvitation, login, redeemReset, type InvitationInfoDto } from "../api";
import { errorText, UNREACHABLE } from "../errors";
import { inWords } from "../status";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Notice } from "../ui/Notice";

export interface OneTimeLink {
  readonly kind: "invite" | "reset";
  readonly token: string;
}

/** Reads `#invite=<token>` or `#reset=<token>`. */
export function readLink(hash: string): OneTimeLink | null {
  const [kind, token] = hash.replace(/^#/, "").split("=");
  return (kind === "invite" || kind === "reset") && token !== undefined && token.length > 0 ? { kind, token } : null;
}

/** Accept an invitation, or set a new password from a reset link. */
export function LinkPage({ link, onDone }: { readonly link: OneTimeLink; readonly onDone: () => void }) {
  const [info, setInfo] = useState<InvitationInfoDto | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (link.kind === "invite") {
      inspectInvitation(link.token).then(setInfo, (err: unknown) => setError(errorText(err, UNREACHABLE)));
    }
  }, [link]);

  const existing = info?.hasAccount === true;
  const title = link.kind === "reset" ? "Set a new password" : info === null ? "Invitation" : `Join ${info.companyName} as ${inWords(info.role).toLowerCase()}`;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (link.kind === "reset") {
        await redeemReset(link.token, password);
      } else if (info !== null && existing) {
        await login(info.email, password);
        await acceptInvitation(link.token);
      } else {
        await acceptInvitation(link.token, password);
      }
      onDone();
    } catch (err) {
      setError(errorText(err, UNREACHABLE));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="oz-auth">
      <h1 className="oz-title">{title}</h1>
      {(link.kind === "reset" || info !== null) && (
        <form id="oz-link-form" className="oz-form" onSubmit={(event) => void submit(event)}>
          {info !== null && <p>{info.email}</p>}
          <Field label={existing ? "Your password" : "New password"} {...(existing ? {} : { help: "At least 12 characters." })}>
            {(control) => (
              <input {...control} type="password" required minLength={existing ? 1 : 12} autoComplete={existing ? "current-password" : "new-password"} value={password} onChange={(e) => setPassword(e.target.value)} />
            )}
          </Field>
        </form>
      )}
      {error !== null && <Notice state="stopped" title={error} />}
      <div className="oz-actions">
        {(link.kind === "reset" || info !== null) && (
          <Button type="submit" form="oz-link-form" kind="main" disabled={busy}>
            {existing ? "Sign in and accept" : link.kind === "reset" ? "Set password" : "Create account"}
          </Button>
        )}
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </main>
  );
}
