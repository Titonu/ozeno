import { useState, type FormEvent } from "react";
import { ApiError, login } from "../api";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Notice } from "../ui/Notice";

/** The server has words of its own for a demo (403) and for a wait after wrong passwords (429). */
export function signInError(err: unknown): string {
  if (err instanceof ApiError && (err.status === 403 || err.status === 429)) {
    return err.message;
  }
  return err instanceof ApiError && err.status === 401 ? "That email and password do not match. Check both and try again." : "Ozeno could not sign you in. Try again in a moment.";
}

export function Login({ onSignedIn }: { readonly onSignedIn: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
      setPassword("");
      onSignedIn();
    } catch (err) {
      setError(signInError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="oz-auth">
      <h1 className="oz-title">Sign in to Ozeno</h1>
      <form className="oz-form" onSubmit={(event) => void submit(event)}>
        <Field label="Email">
          {(control) => <input {...control} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />}
        </Field>
        <Field label="Password">
          {(control) => <input {...control} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
        {error !== null && <Notice state="stopped" title={error} />}
        <Button type="submit" kind="main" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </main>
  );
}
