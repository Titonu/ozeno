import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Option } from "../src/choices";
import { createLoader, type Loaded } from "../src/loading";
import { closedSearch, keyDoes, SearchInput, searchReducer, SearchView, typingDropsChoice, type SearchAction, type SearchState } from "../src/ui/SearchInput";

const apex: Option = { value: "id-1", label: "Apex Supply" };
const birch: Option = { value: "id-2", label: "Birch Wood" };
const answer = (value: readonly Option[]): SearchAction => ({ type: "answered", loaded: { status: "ready", value, reloading: false } });
const run = (...actions: SearchAction[]) => actions.reduce(searchReducer, closedSearch);
const found = run({ type: "type", text: "a" }, answer([apex, birch]));

const noop = () => undefined;
const draw = (state: SearchState, value: Option | null = null) =>
  renderToStaticMarkup(
    <SearchView label="Customer" listId="list" state={state} value={value} control={{ id: "field", required: true }} onType={noop} onOpen={noop} onClose={noop} onMove={noop} onChoose={noop} onRetry={noop} />,
  );

describe("what the search field holds", () => {
  it("drops the old matches as soon as the text changes", () => {
    const typed = searchReducer(searchReducer(found, { type: "move", by: 1 }), { type: "type", text: "ab" });
    expect(typed).toMatchObject({ open: true, text: "ab", matches: [], active: -1, status: "searching" });
  });

  it("starts on no match, and the arrows go round", () => {
    expect(found.active).toBe(-1);
    const move = (state: SearchState, by: 1 | -1) => searchReducer(state, { type: "move", by });
    expect(move(found, 1).active).toBe(0);
    expect(move(found, -1).active).toBe(1);
    expect(move(move(move(found, 1), 1), 1).active).toBe(0);
    expect(move(run({ type: "open" }), 1).active).toBe(-1);
  });

  it("keeps no more than 20 matches", () => {
    const many = Array.from({ length: 30 }, (_, at) => ({ value: `${at}`, label: `Name ${at}` }));
    expect(run({ type: "open" }, answer(many)).matches).toHaveLength(20);
  });

  it("ignores an answer after it closed", () => {
    expect(searchReducer(closedSearch, answer([apex]))).toBe(closedSearch);
    expect(searchReducer(found, { type: "close" })).toEqual(closedSearch);
  });

  it("shows a failed search, and searches the same text again", () => {
    const failed = run({ type: "type", text: "a" }, { type: "answered", loaded: { status: "failed", error: new Error("no") } });
    expect(failed).toMatchObject({ status: "failed", matches: [] });
    expect(searchReducer(failed, { type: "retry" })).toMatchObject({ status: "searching", text: "a" });
  });

  it("never takes the answer for older text", async () => {
    const answers: ((value: readonly Option[]) => void)[] = [];
    let state = closedSearch;
    const loader = createLoader(
      () => new Promise<readonly Option[]>((resolve) => answers.push(resolve)),
      (loaded: Loaded<readonly Option[]>) => {
        state = searchReducer(state, { type: "answered", loaded });
      },
    );
    const type = (text: string) => {
      state = searchReducer(state, { type: "type", text });
      loader.load();
    };
    type("ab");
    type("abc");
    answers[1]!([birch]);
    answers[0]!([apex]);
    await new Promise((done) => setTimeout(done));
    expect(state.matches).toEqual([birch]);
    // A third search starts from a ready loader: its old value is not shown again.
    type("abcd");
    expect(state).toMatchObject({ matches: [], status: "searching" });
  });
});

describe("the keys of the search field", () => {
  const apex: Option = { value: "p1", label: "Apex Supply" };
  const zen: Option = { value: "p2", label: "Zenith" };
  const shut = { open: false, matches: [], active: -1 };
  const list = { open: true, matches: [apex, zen], active: 1 };

  it("opens with an arrow, moves with the arrows, chooses with Enter and closes with Escape", () => {
    expect(keyDoes("ArrowDown", shut)).toEqual({ kind: "open" });
    expect(keyDoes("ArrowUp", shut)).toEqual({ kind: "open" });
    expect(keyDoes("ArrowDown", list)).toEqual({ kind: "move", by: 1 });
    expect(keyDoes("ArrowUp", list)).toEqual({ kind: "move", by: -1 });
    expect(keyDoes("Enter", list)).toEqual({ kind: "choose", match: zen });
    expect(keyDoes("Escape", list)).toEqual({ kind: "close" });
  });

  it("never sends the form from an open list, and leaves other keys alone", () => {
    expect(keyDoes("Enter", { ...list, active: -1 })).toEqual({ kind: "nothing" });
    expect(keyDoes("Enter", shut)).toBeUndefined();
    expect(keyDoes("Escape", shut)).toBeUndefined();
    expect(keyDoes("a", list)).toBeUndefined();
  });

  it("drops the choice as soon as anything is typed over it, so the old record is never posted", () => {
    expect(typingDropsChoice(apex)).toBe(true);
    expect(typingDropsChoice(null)).toBe(false);
  });
});

describe("the search field on screen", () => {
  it("is a labelled combobox, closed at first, showing the name and never the id", () => {
    const html = renderToStaticMarkup(<SearchInput label="Customer" value={apex} onChange={noop} search={async () => []} help="Who buys" />);
    expect(html).toContain("<label for=");
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-autocomplete="list"');
    expect(html).toContain('role="listbox" aria-label="Customer"');
    expect(html).toMatch(/aria-describedby="[^"]+-note"/);
    expect(html).toContain('value="Apex Supply"');
    expect(html).toContain("required");
    expect(html).not.toContain("id-1");
    expect(html).not.toContain("aria-activedescendant");
    const listId = /aria-controls="([^"]+)"/.exec(html)?.[1];
    expect(html).toContain(`<ul id="${listId}" role="listbox"`);
  });

  it("says when it is optional or wrong", () => {
    const html = renderToStaticMarkup(<SearchInput label="Customer" value={null} onChange={noop} search={async () => []} optional error="Choose a customer." />);
    expect(html).toContain("Customer (optional)");
    expect(html).not.toContain("required");
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("oz-field--error");
    expect(html).toContain("Choose a customer.");
  });

  it("points at the option the arrows are on", () => {
    const html = draw(searchReducer(found, { type: "move", by: 1 }));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-activedescendant="list-0"');
    expect(html).toContain('<li id="list-0" role="option" aria-selected="true">Apex Supply</li>');
    expect(html).toContain('<li id="list-1" role="option" aria-selected="false">Birch Wood</li>');
    expect(html).toContain("2 matches");
    expect(html).not.toMatch(/id-[12]/);
  });

  it("says in words what it is doing", () => {
    expect(draw(run({ type: "open" }))).toContain("Searching…");
    expect(draw(run({ type: "open" }, answer([])))).toContain("No matches");
    const failed = draw(run({ type: "open" }, { type: "answered", loaded: { status: "failed", error: new Error("boom") } }));
    expect(failed).toContain("Ozeno could not be reached.");
    expect(failed).toContain("Try again");
    expect(failed).not.toContain("boom");
    expect(draw(closedSearch)).not.toContain("Searching…");
  });

  it("shows what was typed over the chosen name", () => {
    expect(draw(run({ type: "type", text: "bi" }), apex)).toContain('value="bi"');
    expect(draw(run({ type: "open" }), apex)).toContain('value="Apex Supply"');
  });
});
