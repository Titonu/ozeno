import { useState, type FormEvent } from "react";
import { ApiError, login } from "./api";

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
      setError(err instanceof ApiError && err.status === 401 ? "Invalid email or password" : "Could not sign in");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="oz-auth">
      <main className="oz-auth-main">
        <div className="oz-card">
          <h1 className="oz-card-title">Sign in to Ozeno</h1>
          <form className="oz-auth-form" onSubmit={(event) => void submit(event)}>
            <label className="oz-kpi-label" htmlFor="oz-email">Email</label>
            <input id="oz-email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
            <label className="oz-kpi-label" htmlFor="oz-password">Password</label>
            <input id="oz-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            {error !== null && <div className="oz-toast oz-toast-error">{error}</div>}
            <button type="submit" className="oz-btn oz-btn-truth" disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
