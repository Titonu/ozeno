import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createInvitation, createResetLink, fetchMembers, revokeInvitation, setMemberRole, type InvitationDto, type MemberDto, type Role } from "./api";

const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];

/** Owner-only: members, pending invitations, and one-time links. */
export function Members({ onError, onDone }: { readonly onError: (text: string) => void; readonly onDone: (text: string) => void }) {
  const [members, setMembers] = useState<readonly MemberDto[]>([]);
  const [invitations, setInvitations] = useState<readonly InvitationDto[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [link, setLink] = useState<{ readonly label: string; readonly url: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await fetchMembers();
      setMembers(result.members);
      setInvitations(result.invitations);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Could not load members");
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (label: string, action: () => Promise<unknown>) => {
    try {
      await action();
      onDone(label);
      await load();
    } catch (err) {
      onError(err instanceof Error ? err.message : "Action failed");
    }
  };

  const invite = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(`Invitation created for ${email}`, async () => {
      const created = await createInvitation(email, role);
      setLink({ label: `Invitation for ${email} (valid 72 hours)`, url: created.link });
      setEmail("");
    });
  };

  return (
    <div className="oz-card">
      <h2 className="oz-card-title">Members</h2>
      <div className="oz-table-wrap">
        <table className="oz-table">
          <thead>
            <tr>
              <th>Email</th>
              <th>Role</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.userId}>
                <td>{member.email}</td>
                <td>
                  <select aria-label={`Role for ${member.email}`} value={member.role} onChange={(e) => void run(`Role for ${member.email} set to ${e.target.value}`, () => setMemberRole(member.userId, e.target.value as Role))}>
                    {ROLES.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                </td>
                <td>
                  <div className="oz-actions">
                  <button type="button" className="oz-btn oz-btn-danger" onClick={() => void run(`Removed ${member.email}`, () => setMemberRole(member.userId, null))}>
                    Remove
                  </button>
                  <button
                    type="button"
                    className="oz-btn"
                    onClick={() =>
                      void run(`Reset link created for ${member.email}`, async () => {
                        const created = await createResetLink(member.userId);
                        setLink({ label: `Password reset for ${member.email} (valid 1 hour)`, url: created.link });
                      })
                    }
                  >
                    Reset link
                  </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {link !== null && (
        <div>
          <label className="oz-kpi-label" htmlFor="oz-link">{link.label}. Send it to them yourself; it is shown once.</label>
          <input id="oz-link" readOnly value={link.url} onFocus={(e) => e.target.select()} />
          <button type="button" className="oz-btn" onClick={() => setLink(null)}>Done</button>
        </div>
      )}
      <h3 className="oz-card-title">Invite a member</h3>
      <form className="oz-actions" onSubmit={invite}>
        <input type="email" required placeholder="email" aria-label="Email to invite" value={email} onChange={(e) => setEmail(e.target.value)} />
        <select aria-label="Role for the invitation" value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {ROLES.map((r) => (
            <option key={r} value={r}>{r}</option>
          ))}
        </select>
        <button type="submit" className="oz-btn oz-btn-truth">Create invitation</button>
      </form>
      {invitations.length > 0 && (
        <ul>
          {invitations.map((item) => (
            <li key={item.id}>
              {item.email} · {item.role}{" "}
              <button type="button" className="oz-btn" onClick={() => void run(`Revoked ${item.email}`, () => revokeInvitation(item.id))}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
