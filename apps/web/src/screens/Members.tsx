import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createInvitation, createResetLink, fetchMembers, revokeInvitation, setMemberRole, type InvitationDto, type MemberDto, type Role } from "../api";
import { ACTION_UNCERTAIN, errorText, UNREACHABLE } from "../errors";
import { inWords } from "../status";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { LedgerTable } from "../ui/LedgerTable";

const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];

/**
 * Owner-only: members, pending invitations, and one-time links.
 * In a demo company the list is only shown: the server refuses the rest (specs/demo-site.spec.md §7).
 */
export function Members({ demo = false, onError, onDone }: { readonly demo?: boolean; readonly onError: (text: string) => void; readonly onDone: (text: string) => void }) {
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
      onError(errorText(err, UNREACHABLE));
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
      onError(errorText(err, ACTION_UNCERTAIN));
    }
  };

  const invite = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(`Invitation created for ${email}`, async () => {
      const created = await createInvitation(email, role);
      setLink({ label: `Invitation link for ${email}, valid for 72 hours`, url: created.link });
      setEmail("");
    });
  };

  const roleOptions = ROLES.map((r) => (
    <option key={r} value={r}>
      {inWords(r)}
    </option>
  ));

  const actionsOf = (member: MemberDto) => (
    <div className="oz-actions">
      <Button
        kind="link"
        aria-label={`Create reset link for ${member.email}`}
        onClick={() =>
          void run(`Reset link created for ${member.email}`, async () => {
            const created = await createResetLink(member.userId);
            setLink({ label: `Password reset link for ${member.email}, valid for 1 hour`, url: created.link });
          })
        }
      >
        Create reset link
      </Button>
      <Button kind="danger" aria-label={`Remove ${member.email}`} onClick={() => void run(`${member.email} removed`, () => setMemberRole(member.userId, null))}>
        Remove
      </Button>
    </div>
  );

  return (
    <>
      <h1 className="oz-title">Members</h1>
      {demo && <p>These five people are the whole company. Invitations, role changes and reset links are off in the demo. To see what another person sees, use Switch person above.</p>}
      <LedgerTable
        label="Members"
        rows={members}
        rowKey={(member) => member.userId}
        empty="No members yet."
        columns={[
          { head: "Email", cell: (member) => member.email },
          {
            head: "Role",
            cell: (member) =>
              demo ? (
                inWords(member.role)
              ) : (
                <select aria-label={`Role for ${member.email}`} value={member.role} onChange={(e) => void run(`Role for ${member.email} set to ${e.target.value}`, () => setMemberRole(member.userId, e.target.value as Role))}>
                  {roleOptions}
                </select>
              ),
          },
          ...(demo ? [] : [{ head: "Action", cell: actionsOf }]),
        ]}
      />
      {link !== null && (
        <div className="oz-link">
          <Field label={link.label} help="Send it yourself. Ozeno shows it only once.">
            {(control) => <input {...control} className="oz-code" readOnly value={link.url} onFocus={(e) => e.target.select()} />}
          </Field>
          <Button onClick={() => setLink(null)}>Done</Button>
        </div>
      )}
      {!demo && (
        <section>
          <h2 className="oz-section">Invite a member</h2>
          <form className="oz-row-form" onSubmit={invite}>
            <Field label="Email">{(control) => <input {...control} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
            <Field label="Role">
              {(control) => (
                <select {...control} value={role} onChange={(e) => setRole(e.target.value as Role)}>
                  {roleOptions}
                </select>
              )}
            </Field>
            <Button type="submit" kind="main">
              Create invitation
            </Button>
          </form>
        </section>
      )}
      {!demo && invitations.length > 0 && (
        <section>
          <h2 className="oz-section">Open invitations</h2>
          <LedgerTable
            label="Open invitations"
            rows={invitations}
            rowKey={(item) => item.id}
            empty="No open invitations."
            columns={[
              { head: "Email", cell: (item) => item.email },
              { head: "Role", cell: (item) => inWords(item.role) },
              {
                head: "Action",
                cell: (item) => (
                  <Button kind="danger" aria-label={`Revoke the invitation for ${item.email}`} onClick={() => void run(`Invitation for ${item.email} revoked`, () => revokeInvitation(item.id))}>
                    Revoke
                  </Button>
                ),
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
