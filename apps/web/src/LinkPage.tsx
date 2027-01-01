import { useEffect, useState, type FormEvent } from "react";
import { ApiError, acceptInvitation, inspectInvitation, login, redeemReset, type InvitationInfoDto } from "./api";

export interface OneTimeLink {
  readonly kind: "invite" | "reset";
  readonly token: string;
}

/** Reads `#invite=<token>` or `#reset=<token>`. */
export function readLink(hash: string): OneTimeLink | null {
  const [kind, token] = hash.replace(/^#/, "").split("=");
  return (kind === "invite" || kind === "reset") && token !== undefined && token.length > 0 ? { kind, token } : null;
}

function messageOf(err: unknown): string {
  return err instanceof ApiError ? err.message : "Something went wrong";
}

/** Accept an invitation, or set a new password from a reset link. */
export function LinkPage({ link, onDone }: { readonly link: OneTimeLink; readonly onDone: () => void }) {
  const [info, setInfo] = useState<InvitationInfoDto | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (link.kind === "invite") {
      inspectInvitation(link.token).then(setInfo, (err: unknown) => setError(messageOf(err)));
    }
  }, [link]);

  const existing = info?.hasAccount === true;
  const title = link.kind === "reset" ? "Set a new password" : info === null ? "Invitation" : `Join ${info.companyName} as ${info.role}`;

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
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="oz-auth">
      <main className="oz-auth-main">
        <div className="oz-card">
          <h1 className="oz-card-title">{title}</h1>
          {(link.kind === "reset" || info !== null) && (
            <form className="oz-auth-form" onSubmit={(event) => void submit(event)}>
              {info !== null && <div className="oz-kpi-label">{info.email}</div>}
              <label className="oz-kpi-label" htmlFor="oz-link-password">
                {existing ? "Your password" : "Choose a password (12+ characters)"}
              </label>
              <input
                id="oz-link-password"
                type="password"
                required
                minLength={existing ? 1 : 12}
                autoComplete={existing ? "current-password" : "new-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button type="submit" className="oz-btn oz-btn-truth" disabled={busy}>
                {existing ? "Sign in and accept" : link.kind === "reset" ? "Set password" : "Create account"}
              </button>
            </form>
          )}
          {error !== null && <div className="oz-toast oz-toast-error">{error}</div>}
          <button type="button" className="oz-btn" onClick={onDone}>
            Cancel
          </button>
        </div>
      </main>
    </div>
  );
}
