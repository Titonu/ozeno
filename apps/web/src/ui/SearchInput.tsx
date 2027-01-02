/**
 * Choosing a contact or product by typing: a WAI-ARIA combobox with a listbox below it.
 * It shows names only, never an id.
 */
import { useEffect, useId, useReducer, useRef, type AriaAttributes, type KeyboardEvent } from "react";
import type { Option } from "../choices";
import { errorText, UNREACHABLE } from "../errors";
import { createLoader, type Loaded, type Loader } from "../loading";
import { Button } from "./Button";
import { Field } from "./Field";

export const MOST_MATCHES = 20;

export interface SearchState {
  readonly open: boolean;
  /** What was typed since the list opened. `null` shows the name of the chosen one. */
  readonly text: string | null;
  readonly matches: readonly Option[];
  /** The match the arrow keys are on, or -1. */
  readonly active: number;
  readonly status: "searching" | "ready" | "failed";
  readonly error?: unknown;
}

export type SearchAction =
  | { readonly type: "open" }
  | { readonly type: "type"; readonly text: string }
  | { readonly type: "retry" }
  | { readonly type: "move"; readonly by: 1 | -1 }
  | { readonly type: "close" }
  | { readonly type: "answered"; readonly loaded: Loaded<readonly Option[]> };

export const closedSearch: SearchState = { open: false, text: null, matches: [], active: -1, status: "searching" };

/** Old matches go as soon as the text changes, so Enter can never choose one that was found for other text. */
const searching = (text: string | null): SearchState => ({ open: true, text, matches: [], active: -1, status: "searching" });

export function searchReducer(state: SearchState, action: SearchAction): SearchState {
  switch (action.type) {
    case "open":
      return searching(null);
    case "type":
      return searching(action.text);
    case "retry":
      return searching(state.text);
    case "close":
      return closedSearch;
    case "move": {
      const count = state.matches.length;
      if (!state.open || count === 0) return state;
      const active = state.active < 0 ? (action.by === 1 ? 0 : count - 1) : (state.active + action.by + count) % count;
      return { ...state, active };
    }
    case "answered": {
      const { loaded } = action;
      // The loader drops late answers. This drops one that arrives after the list was closed, and an old value being reloaded.
      if (!state.open || loaded.status === "loading" || (loaded.status === "ready" && loaded.reloading)) return state;
      if (loaded.status === "failed") return { ...state, matches: [], active: -1, status: "failed", error: loaded.error };
      return { ...state, matches: loaded.value.slice(0, MOST_MATCHES), active: -1, status: "ready" };
    }
  }
}

/** What a label, or a table cell without one, puts on the field. */
export interface SearchControlProps extends AriaAttributes {
  readonly id?: string;
  readonly required?: boolean;
  readonly autoFocus?: boolean;
}

interface SearchViewProps {
  /** Names the list of matches. */
  readonly label: string;
  readonly listId: string;
  readonly state: SearchState;
  readonly value: Option | null;
  readonly control: SearchControlProps;
  readonly onType: (text: string) => void;
  readonly onOpen: () => void;
  readonly onClose: () => void;
  readonly onMove: (by: 1 | -1) => void;
  readonly onChoose: (match: Option) => void;
  readonly onRetry: () => void;
}

export type KeyDoes = { readonly kind: "move"; readonly by: 1 | -1 } | { readonly kind: "open" } | { readonly kind: "choose"; readonly match: Option } | { readonly kind: "close" } | { readonly kind: "nothing" };

/** What a key does in the field. Undefined leaves the key to the browser, so Enter on a closed list sends the form. */
export function keyDoes(key: string, state: Pick<SearchState, "open" | "matches" | "active">): KeyDoes | undefined {
  if (key === "ArrowDown" || key === "ArrowUp") {
    return state.open ? { kind: "move", by: key === "ArrowDown" ? 1 : -1 } : { kind: "open" };
  }
  if (key === "Enter" && state.open) {
    // An open list never sends the form: nothing is chosen yet.
    const match = state.matches[state.active];
    return match === undefined ? { kind: "nothing" } : { kind: "choose", match };
  }
  return key === "Escape" && state.open ? { kind: "close" } : undefined;
}

/**
 * Whether typing drops the choice. It always does: typed text is not the chosen record, and a form must never
 * post the old one when another name was typed over it.
 */
export const typingDropsChoice = (value: Option | null): boolean => value !== null;

const optionId = (listId: string, index: number) => `${listId}-${index}`;

/** The markup and the keys, with no state of its own, so that a test can draw it in any state. */
export function SearchView({ label, listId, state, value, control, onType, onOpen, onClose, onMove, onChoose, onRetry }: SearchViewProps) {
  const { open, matches, active, status } = state;
  const note = !open ? "" : status === "searching" ? "Searching…" : status === "failed" ? errorText(state.error, UNREACHABLE) : matches.length === 0 ? "No matches" : "";

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    const does = keyDoes(event.key, state);
    if (does === undefined) return;
    event.preventDefault();
    if (does.kind === "move") onMove(does.by);
    else if (does.kind === "open") onOpen();
    else if (does.kind === "choose") onChoose(does.match);
    else if (does.kind === "close") {
      event.stopPropagation();
      onClose();
    }
  }

  return (
    <div
      className="oz-search"
      onBlur={(event) => {
        // Moving to "Try again" is not leaving.
        if (!event.currentTarget.contains(event.relatedTarget)) onClose();
      }}
    >
      <input
        {...control}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? optionId(listId, active) : undefined}
        autoComplete="off"
        maxLength={200}
        value={state.text ?? value?.label ?? ""}
        onChange={(event) => onType(event.target.value)}
        onClick={(event) => {
          if (open) return;
          // Selected, so that typing replaces the name.
          event.currentTarget.select();
          onOpen();
        }}
        onKeyDown={onKeyDown}
      />
      {/* Pressing inside the list must not take the focus from the field. */}
      <div className="oz-search-popup" hidden={!open} onMouseDown={(event) => event.preventDefault()}>
        <ul id={listId} role="listbox" aria-label={label}>
          {matches.map((match, index) => (
            <li key={match.value} id={optionId(listId, index)} role="option" aria-selected={index === active} onClick={() => onChoose(match)}>
              {match.label}
            </li>
          ))}
        </ul>
        <div role="status">
          {note !== "" && <p className="oz-search-note">{note}</p>}
          {open && status === "ready" && matches.length > 0 && <span className="oz-sr">{matches.length === 1 ? "1 match" : `${matches.length} matches`}</span>}
        </div>
        {open && status === "failed" && <Button onClick={onRetry}>Try again</Button>}
      </div>
    </div>
  );
}

export interface SearchBoxProps {
  readonly label: string;
  readonly value: Option | null;
  readonly onChange: (next: Option | null) => void;
  /** Up to 20 matches for what was typed, which is empty when the list has just opened. */
  readonly search: (text: string) => Promise<readonly Option[]>;
  readonly control: SearchControlProps;
}

/** The field without a label of its own, such as in a table cell. */
export function SearchBox({ label, value, onChange, search, control }: SearchBoxProps) {
  const listId = useId();
  const [state, dispatch] = useReducer(searchReducer, closedSearch);
  const latestSearch = useRef(search);
  latestSearch.current = search;
  const text = useRef("");
  const loader = useRef<Loader | null>(null);

  useEffect(() => {
    const made = createLoader(
      () => latestSearch.current(text.current),
      (loaded) => dispatch({ type: "answered", loaded }),
    );
    loader.current = made;
    return made.dispose;
  }, []);

  useEffect(() => {
    if (state.active >= 0) document.getElementById(optionId(listId, state.active))?.scrollIntoView({ block: "nearest" });
  }, [state.active, listId]);

  function ask(next: string) {
    text.current = next;
    loader.current?.load();
  }

  return (
    <SearchView
      label={label}
      listId={listId}
      state={state}
      value={value}
      control={control}
      onType={(next) => {
        if (typingDropsChoice(value)) onChange(null);
        dispatch({ type: "type", text: next });
        ask(next);
      }}
      onOpen={() => {
        dispatch({ type: "open" });
        ask("");
      }}
      onClose={() => dispatch({ type: "close" })}
      onMove={(by) => dispatch({ type: "move", by })}
      onChoose={(match) => {
        onChange(match);
        dispatch({ type: "close" });
      }}
      onRetry={() => {
        dispatch({ type: "retry" });
        ask(text.current);
      }}
    />
  );
}

interface SearchInputProps extends Omit<SearchBoxProps, "control"> {
  readonly help?: string;
  readonly error?: string;
  readonly optional?: boolean;
  readonly autoFocus?: boolean;
}

export function SearchInput({ help, error, optional = false, autoFocus, ...box }: SearchInputProps) {
  return (
    <Field label={optional ? `${box.label} (optional)` : box.label} {...(help === undefined ? {} : { help })} {...(error === undefined ? {} : { error })}>
      {(control) => <SearchBox {...box} control={{ ...control, required: !optional, ...(autoFocus === undefined ? {} : { autoFocus }) }} />}
    </Field>
  );
}
