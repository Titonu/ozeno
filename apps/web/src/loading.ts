/**
 * Loading, reloading and dropping late answers (specs/page-loading.spec.md §4).
 * It takes its reads as inputs, so tests run it without a browser.
 *
 * Every loader counts its loads. An answer that is not from the latest one is dropped, whether it succeeded or not.
 */

export type Loaded<T> =
  | { readonly status: "loading" }
  /** `reloading`: the old value stays on screen while a new one is on its way, so the page does not flash empty. */
  | { readonly status: "ready"; readonly value: T; readonly reloading: boolean }
  /** A failed reload drops the old value: after a save it could be wrong. */
  | { readonly status: "failed"; readonly error: unknown };

export interface Loader {
  /** The first load, a reload and "Try again" are all this. */
  readonly load: () => void;
  /** Nothing is reported after this. */
  readonly dispose: () => void;
}

export function createLoader<T>(read: () => Promise<T>, onChange: (state: Loaded<T>) => void): Loader {
  let latest = 0;
  let disposed = false;
  let state: Loaded<T> = { status: "loading" };
  const report = (next: Loaded<T>) => {
    state = next;
    onChange(next);
  };
  // `async`, so that a read that throws at once is reported like one that fails later.
  const ask = async () => read();
  return {
    load() {
      if (disposed) return;
      const mine = ++latest;
      report(state.status === "ready" ? { ...state, reloading: true } : { status: "loading" });
      void ask().then(
        (value) => {
          if (mine === latest) report({ status: "ready", value, reloading: false });
        },
        (error: unknown) => {
          if (mine === latest) report({ status: "failed", error });
        },
      );
    },
    dispose() {
      disposed = true;
      latest += 1;
    },
  };
}

export const PAGE_SIZE = 50;
/** The most rows a reload asks for, which is the most the server gives in one page. */
export const MOST_RELOADED = 100;

export interface PageRequest {
  readonly limit: number;
  readonly cursor?: string;
}

export interface Page<Row, Total = never> {
  readonly rows: readonly Row[];
  readonly nextCursor?: string | undefined;
  /** Added up by the server, on the lists that have one. */
  readonly total?: Total | undefined;
}

export type ReadPage<Row, Query, Total = never> = (query: Query, page: PageRequest) => Promise<Page<Row, Total>>;

/** Every row of a list, page after page, for a choice that must not leave one out. One failed page fails the whole read. */
export async function readEveryPage<Row, Total = never>(readPage: (page: PageRequest) => Promise<Page<Row, Total>>): Promise<readonly Row[]> {
  const rows: Row[] = [];
  let cursor: string | undefined;
  do {
    const page = await readPage({ limit: MOST_RELOADED, ...(cursor === undefined ? {} : { cursor }) });
    rows.push(...page.rows);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return rows;
}

export interface ListState<Row, Query, Total = never> {
  readonly rows: readonly Row[];
  readonly total: Total | undefined;
  readonly hasMore: boolean;
  /** An answer for this query has arrived, so no rows means there are none. */
  readonly loaded: boolean;
  /** A first load or a reload is on its way. */
  readonly loading: boolean;
  readonly loadingMore: boolean;
  /** After a failed "more" the rows stay. After a failed load or reload there are none. */
  readonly failed: { readonly during: "load" | "more"; readonly error: unknown } | undefined;
  readonly query: Query | undefined;
}

export function emptyList<Row, Query, Total = never>(query: Query | undefined, loading: boolean): ListState<Row, Query, Total> {
  return { rows: [], total: undefined, hasMore: false, loaded: false, loading, loadingMore: false, failed: undefined, query };
}

export interface List<Query> {
  /** A new query: the first page, in place of what was shown. */
  readonly load: (query: Query) => void;
  /** The next page, added below. Does nothing while a load is on its way or when there is no more. */
  readonly more: () => void;
  /** The same query again, with as many rows as were shown, in one request. The old rows stay meanwhile. */
  readonly reload: () => void;
  /** "Try again": repeats what failed. */
  readonly retry: () => void;
  readonly dispose: () => void;
}

export function createList<Row, Query, Total = never>(readPage: ReadPage<Row, Query, Total>, onChange: (state: ListState<Row, Query, Total>) => void): List<Query> {
  let latest = 0;
  let disposed = false;
  let state = emptyList<Row, Query, Total>(undefined, false);
  let cursor: string | undefined;
  /** Rows on screen at the last answer. It outlives a failed reload, so "Try again" asks for the same. */
  let shown = 0;
  let asked: { readonly query: Query } | undefined;

  const report = (next: Partial<ListState<Row, Query, Total>>) => {
    state = { ...state, ...next };
    onChange(state);
  };
  const ask = async (query: Query, page: PageRequest) => readPage(query, page);

  /** A load or a reload: its answer replaces the rows. */
  function fill(query: Query, limit: number) {
    const mine = ++latest;
    report({ loading: true, loadingMore: false, failed: undefined, query });
    void ask(query, { limit }).then(
      (page) => {
        if (mine !== latest) return;
        cursor = page.nextCursor;
        shown = page.rows.length;
        report({ rows: page.rows, total: page.total, hasMore: cursor !== undefined, loaded: true, loading: false });
      },
      (error: unknown) => {
        if (mine !== latest) return;
        cursor = undefined;
        report({ rows: [], total: undefined, hasMore: false, loaded: false, loading: false, failed: { during: "load", error } });
      },
    );
  }

  function load(query: Query) {
    if (disposed) return;
    asked = { query };
    cursor = undefined;
    shown = 0;
    state = emptyList(query, true);
    fill(query, PAGE_SIZE);
  }

  function more() {
    if (disposed || asked === undefined || cursor === undefined || state.loading || state.loadingMore) return;
    // Not a load of its own: it belongs to the rows that are there, and a later load or reload overtakes it.
    const mine = latest;
    report({ loadingMore: true, failed: undefined });
    void ask(asked.query, { limit: PAGE_SIZE, cursor }).then(
      (page) => {
        if (mine !== latest) return;
        cursor = page.nextCursor;
        const rows = [...state.rows, ...page.rows];
        shown = rows.length;
        report({ rows, total: page.total ?? state.total, hasMore: cursor !== undefined, loadingMore: false });
      },
      (error: unknown) => {
        if (mine === latest) report({ loadingMore: false, failed: { during: "more", error } });
      },
    );
  }

  function reload() {
    if (disposed || asked === undefined) return;
    // At least one page, so that a record just added to a short list is not left out.
    fill(asked.query, Math.min(MOST_RELOADED, Math.max(PAGE_SIZE, shown)));
  }

  return {
    load,
    more,
    reload,
    retry: () => (state.failed?.during === "more" ? more() : reload()),
    dispose() {
      disposed = true;
      latest += 1;
    },
  };
}
