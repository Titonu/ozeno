import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, approveProposal, fetchProposal, rejectProposal, type ProposalDetailDto, type ProposalDto, type WorkspaceDto } from "../api";
import { ACTION_UNCERTAIN, errorText, UNREACHABLE } from "../errors";
import type { Loaded } from "../loading";
import type { ProposalsState } from "../shell";
import { inWords } from "../status";
import { useLoaded } from "../useLoading";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Notice } from "../ui/Notice";
import { Failed } from "../ui/Sections";
import { posts, ProposalState, ProposalView } from "./ProposalView";
import { moment, type Message } from "./shared";

interface Callbacks {
  readonly onMessage: (message: Message | null) => void;
  /** Reloads the data, then shows what was done. */
  readonly onSaved: (done: string, posts: boolean) => Promise<void>;
  /** Loads the list again: it may be out of date, or did not load. */
  readonly onStale: () => Promise<unknown>;
}

/** Where the chosen proposal comes from. The shell keeps it in the address (specs/phone.spec.md §4). */
interface Choice {
  /** The proposal the address names, or the person chose. Null for none. */
  readonly chosen: string | null;
  /** True when the address itself asked for `chosen`, and nobody picked it from the list. */
  readonly arrived?: boolean;
  /** The phone layout: the list first, then one proposal alone. */
  readonly phone?: boolean;
  /** Stands above a proposal on a phone, where the company choice is inside the closed menu. */
  readonly companyName?: string;
  /** Offers notifications above the list. */
  readonly offer?: ReactNode;
  readonly onChoose: (id: string) => void;
  /** Back to the list. */
  readonly onClose: () => void;
  /** The proposal the address asked for is not there for this person. */
  readonly onCannotOpen: (id: string) => void;
}

/** The same page for a broken address, an unknown proposal, one this person may not read and another company. It does not say which. */
export function CannotOpenProposal({ onApprovals }: { readonly onApprovals: () => void }) {
  return (
    <>
      <h1 className="oz-title">This proposal cannot be opened</h1>
      <div className="oz-actions">
        <Button onClick={onApprovals}>Open Approvals</Button>
      </div>
    </>
  );
}

/** What agents propose, for the people who could do it themselves. */
export function Approvals({ workspace, list, failure, chosen, arrived = false, phone = false, companyName, offer, onChoose, onClose, onCannotOpen, ...callbacks }: { readonly workspace: WorkspaceDto } & Choice & ProposalsState & Callbacks) {
  const proposals = list?.proposals ?? [];
  const waiting = proposals.filter((proposal) => proposal.status === "pending");
  const decided = proposals.filter((proposal) => proposal.status !== "pending");
  const first = waiting[0]?.id;
  const beside = useRef<HTMLDivElement>(null);
  // At a desk the first waiting proposal is on screen before anyone chooses. It is taken once: the page
  // must not move on to another proposal under the person's pointer.
  const [opening, setOpening] = useState<string | null>(null);
  useEffect(() => {
    if (opening === null && first !== undefined) {
      setOpening(first);
    }
  }, [opening, first]);
  // On a phone nothing is chosen until the person taps.
  const shown = chosen ?? (phone ? null : opening);
  const alone = phone && shown !== null;

  /** The proposal on screen now, for a decision that finishes after the person has moved on. */
  const onScreen = useRef(shown);
  onScreen.current = shown;
  /** Set when a decision brings the list back, so that the list starts at the message of what was done. */
  const justDecided = useRef(false);

  // A proposal that replaces the list starts at its top. So does the list after a decision: the browser would
  // otherwise put it back where it was scrolled to, with the message out of sight.
  useEffect(() => {
    if (alone || justDecided.current) {
      justDecided.current = false;
      window.scrollTo(0, 0);
      const later = requestAnimationFrame(() => window.scrollTo(0, 0));
      return () => cancelAnimationFrame(later);
    }
    return undefined;
  }, [alone, shown]);

  /** Back to the list after a decision, unless the person is reading another proposal by now. */
  const closeDecided = (id: string) => {
    if (onScreen.current === id) {
      justDecided.current = true;
      onClose();
    }
  };

  const items = (proposals: readonly ProposalDto[]) => (
    <ul>
      {proposals.map((proposal) => (
        <li key={proposal.id}>
          <button
            type="button"
            className="oz-item"
            aria-current={proposal.id === shown ? "true" : undefined}
            onClick={() => {
              callbacks.onMessage(null);
              onChoose(proposal.id);
              // On a narrow window that is not a phone the proposal is below the list, out of sight.
              const place = beside.current;
              if (place !== null && place.offsetTop > (place.previousElementSibling as HTMLElement).offsetTop) {
                place.scrollIntoView();
              }
            }}
          >
            <ProposalState proposal={proposal} compact />
            <span>
              <strong>{proposal.title}</strong>
              {proposal.subject !== null && <span className="oz-item-subject">{proposal.subject}</span>}
              {proposal.reason !== null && <small className="oz-clip">“{proposal.reason}”</small>}
              <small className="oz-muted">
                {proposal.status === "pending" ? "" : `${inWords(proposal.status)}. `}
                {proposal.agent.name}, {moment(proposal.createdAt)}
              </small>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );

  const retry = () => void callbacks.onStale();
  /** In the list's place, or above it when it is from an earlier load. */
  const listState =
    failure === null ? (
      list === null && <p className="oz-muted">Loading…</p>
    ) : list === null ? (
      <Failed title="The proposals could not be loaded" error={failure.error} onRetry={retry} />
    ) : (
      <>
        <Notice state="attention" title="This list may be out of date" detail={errorText(failure.error, UNREACHABLE)} />
        <div className="oz-actions">
          <Button onClick={retry}>Try again</Button>
        </div>
      </>
    );
  // "None yet" is said only of a list that just loaded.
  const none = list !== null && proposals.length === 0;

  const decision = shown !== null && (
    <Decision
      key={shown}
      id={shown}
      scale={workspace.scale}
      {...callbacks}
      {...(alone ? { onDecided: () => closeDecided(shown) } : {})}
      {...(arrived && shown === chosen ? { onGone: () => onCannotOpen(shown) } : {})}
    />
  );

  if (alone) {
    return (
      <>
        <h1 className="oz-title">Approvals</h1>
        <div className="oz-decision oz-decision--alone">
          <div className="oz-actions">
            <Button onClick={onClose}>Back to approvals</Button>
          </div>
          {companyName !== undefined && (
            <p className="oz-company">
              <span className="oz-muted">Company</span> <strong>{companyName}</strong>
            </p>
          )}
          {decision}
        </div>
      </>
    );
  }

  return (
    <>
      <h1 className="oz-title">Approvals</h1>
      {offer}
      {proposals.length === 0 && (list === null ? shown === null : true) ? (
        <>
          {listState}
          {none && failure === null && <p className="oz-muted">No proposals yet. When an agent proposes a change, you check it and decide here.</p>}
        </>
      ) : (
        <div className="oz-approvals">
          <div className="oz-inbox">
            {listState}
            {list !== null && (
              <section>
                <h2 className="oz-section">Waiting for you</h2>
                {waiting.length === 0 ? <p className="oz-muted">Nothing is waiting.</p> : items(waiting)}
              </section>
            )}
            {decided.length > 0 && (
              <section>
                <h2 className="oz-section">Earlier</h2>
                {items(decided)}
              </section>
            )}
            {list?.more === true && <p className="oz-muted">Older proposals are not listed.</p>}
          </div>
          <div className="oz-decision" ref={beside}>
            {decision}
          </div>
        </div>
      )}
    </>
  );
}

/** One proposal on its way, not loaded, or on screen. */
export function DecisionView({ state, onRetry, children }: { readonly state: Loaded<ProposalDetailDto>; readonly onRetry: () => void; readonly children: (proposal: ProposalDetailDto) => ReactNode }) {
  if (state.status === "ready") {
    return children(state.value);
  }
  if (state.status === "loading") {
    return <p className="oz-muted">Loading…</p>;
  }
  // The server's own words say that it is gone, and asking again would not bring it back.
  if (state.error instanceof ApiError && state.error.status === 404) {
    return <Notice state="stopped" title={state.error.message} />;
  }
  return <Failed title="This proposal could not be loaded" error={state.error} onRetry={onRetry} />;
}

/** True when the server says the proposal is not there for this person. It gives one answer for unknown and for not allowed. */
export const isGone = (error: unknown): boolean => error instanceof ApiError && (error.status === 404 || error.status === 403);

interface DecisionProps extends Callbacks {
  readonly id: string;
  readonly scale: number;
  /** Called after a decision was saved and said. On a phone the list returns then. */
  readonly onDecided?: () => void;
  /** Called instead of showing why, when the proposal an address asked for is not there. */
  readonly onGone?: () => void;
}

function Decision({ id, scale, onMessage, onSaved, onStale, onDecided, onGone }: DecisionProps) {
  const { state, reload } = useLoaded(() => fetchProposal(id), [id]);
  const gone = onGone !== undefined && state.status === "failed" && isGone(state.error);
  useEffect(() => {
    if (gone) {
      onGone();
    }
    // Once for each proposal: the shell then shows its own page in place of this one.
  }, [gone, id]);
  /** What came after the first load: the preview as it is now, after a decision or instead of one. */
  const [newer, setNewer] = useState<ProposalDetailDto | null>(null);
  const proposal = newer ?? (state.status === "ready" ? state.value : null);
  /** The version that replaced the one the person tried to approve. */
  const [changedTo, setChangedTo] = useState<number | null>(null);
  const top = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");

  // At a desk the buttons stay in view while the page is scrolled, and on a phone they are at the end of the
  // changes. Either way the answer must come into view. Without this, a person could approve again without
  // noticing that the result is a new one.
  useEffect(() => {
    if (changedTo !== null) {
      top.current?.scrollIntoView();
    }
  }, [changedTo]);

  /** Shows a preview, and says so when it is not the one that was on screen. */
  const show = (next: ProposalDetailDto) => {
    if (next.status === "pending" && next.preview.version !== proposal?.preview.version) {
      setChangedTo(next.preview.version);
    }
    setNewer(next);
  };
  const load = async () => show(await fetchProposal(id));

  /** `action` returns false when nothing was decided. */
  const decide = async (action: () => Promise<boolean>) => {
    setBusy(true);
    onMessage(null);
    try {
      if (await action()) {
        window.scrollTo(0, 0);
      }
    } catch (err) {
      onMessage({ state: "stopped", title: errorText(err, ACTION_UNCERTAIN) });
      // Someone else may have decided, or the answer got lost: show what the server has now.
      await Promise.all([load().catch(() => undefined), onStale()]);
      window.scrollTo(0, 0);
    } finally {
      setBusy(false);
    }
  };

  // Only a proposal on screen has buttons that call these.
  const actions = (proposal: ProposalDetailDto) => {
    const saved = async (done: string, posted: boolean) => {
      // The decision is saved by now, so a failed reload must not read as a failed decision.
      await load().catch(() => undefined);
      await onSaved(done, posted);
    };

    const approve = () =>
      void decide(async () => {
        const outcome = await approveProposal(id, proposal.preview.version);
        if (outcome.status === "changed") {
          show(outcome.proposal);
          return false;
        }
        await saved(`Approved: ${proposal.title}`, posts(proposal));
        onDecided?.();
        return true;
      });

    const reject = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void decide(async () => {
        await rejectProposal(id, reason.trim() === "" ? undefined : reason.trim());
        await saved(`Rejected: ${proposal.title}`, false);
        onDecided?.();
        return true;
      });
    };

    return (
      <section ref={top} className="oz-proposal" aria-label="Proposal">
        {changedTo !== null && proposal.status === "pending" && (
          <Notice state="attention" title="The result would differ from what you saw" detail="Nothing was saved. The changes below are the new ones. Check them, then decide again." />
        )}
        <ProposalView proposal={proposal} scale={scale} />
        {proposal.status === "pending" &&
          (rejecting ? (
            <form className="oz-bar" onSubmit={reject}>
              <Field label="Reason (optional)" help="The agent can read it.">
                {(control) => <input {...control} autoFocus maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />}
              </Field>
              <Button type="submit" kind="danger" disabled={busy}>
                Reject proposal
              </Button>
              <Button disabled={busy} onClick={() => setRejecting(false)}>
                Cancel
              </Button>
            </form>
          ) : (
            <div className="oz-bar">
              <Button
                kind="main"
                disabled={busy}
                // The second click of a double-click must not approve a new result nobody has read.
                onClick={(event) => event.detail < 2 && approve()}
              >
                {posts(proposal) ? "Approve and post" : "Approve"}
              </Button>
              <Button disabled={busy} onClick={() => setRejecting(true)}>
                Reject
              </Button>
              <span className="oz-muted">{changedTo === null ? "Nothing is saved until you approve." : "The result is a new one. Check it before you decide."}</span>
            </div>
          ))}
      </section>
    );
  };

  if (gone) {
    return null;
  }
  return (
    <DecisionView state={proposal === null ? state : { status: "ready", value: proposal, reloading: false }} onRetry={reload}>
      {actions}
    </DecisionView>
  );
}
