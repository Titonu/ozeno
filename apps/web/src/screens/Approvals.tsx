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

/** What agents propose, for the people who could do it themselves. */
export function Approvals({ workspace, list, failure, opened, ...callbacks }: { readonly workspace: WorkspaceDto; /** The proposal another page opened. */ readonly opened?: string } & ProposalsState & Callbacks) {
  // Chosen once and then only by the person: the page must not move on to another proposal under their pointer.
  const [chosen, setChosen] = useState<string | null>(opened ?? null);
  const proposals = list?.proposals ?? [];
  const waiting = proposals.filter((proposal) => proposal.status === "pending");
  const decided = proposals.filter((proposal) => proposal.status !== "pending");
  const first = waiting[0]?.id;
  const beside = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (chosen === null && first !== undefined) {
      setChosen(first);
    }
  }, [chosen, first]);

  const items = (proposals: readonly ProposalDto[]) => (
    <ul>
      {proposals.map((proposal) => (
        <li key={proposal.id}>
          <button
            type="button"
            className="oz-item"
            aria-current={proposal.id === chosen ? "true" : undefined}
            onClick={() => {
              callbacks.onMessage(null);
              setChosen(proposal.id);
              // On a narrow screen the proposal is below the list, out of sight.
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

  return (
    <>
      <h1 className="oz-title">Approvals</h1>
      {proposals.length === 0 && (list === null ? chosen === null : true) ? (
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
            {chosen !== null && <Decision key={chosen} id={chosen} scale={workspace.scale} {...callbacks} />}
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

function Decision({ id, scale, onMessage, onSaved, onStale }: { readonly id: string; readonly scale: number } & Callbacks) {
  const { state, reload } = useLoaded(() => fetchProposal(id), [id]);
  /** What came after the first load: the preview as it is now, after a decision or instead of one. */
  const [newer, setNewer] = useState<ProposalDetailDto | null>(null);
  const proposal = newer ?? (state.status === "ready" ? state.value : null);
  /** The version that replaced the one the person tried to approve. */
  const [changedTo, setChangedTo] = useState<number | null>(null);
  const top = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");

  // The buttons stay in view while the page is scrolled, so the answer must come into view too. Without
  // this, a person could approve again without noticing that the result is a new one.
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
        return true;
      });

    const reject = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void decide(async () => {
        await rejectProposal(id, reason.trim() === "" ? undefined : reason.trim());
        await saved(`Rejected: ${proposal.title}`, false);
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

  return (
    <DecisionView state={proposal === null ? state : { status: "ready", value: proposal, reloading: false }} onRetry={reload}>
      {actions}
    </DecisionView>
  );
}
