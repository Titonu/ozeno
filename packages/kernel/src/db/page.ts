import { and, asc, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { getTableConfig, type AnyPgColumn } from "drizzle-orm/pg-core";
import type { SecurityContext } from "../index.js";
import { FieldConflictError } from "./errors.js";

/**
 * Lists in pages (specs/mcp-server.spec.md §4). A page starts after the last row of the one before, so
 * PostgreSQL reads only the rows it returns, and a row added meanwhile shifts nothing.
 */

export interface PageRequest {
  readonly limit: number;
  /** From the page before. It holds a position and nothing else. */
  readonly cursor?: string | undefined;
}

export interface Page<T> {
  readonly rows: readonly T[];
  /** Absent when there is nothing more. */
  readonly nextCursor?: string;
}

/** What each kind of key looks like as text. Anything else would fail inside PostgreSQL. */
const KEYS = {
  text: (value: string) => !value.includes("\0"),
  bigint: (value: string) => /^\d{1,18}$/.test(value),
  integer: (value: string) => /^\d{1,9}$/.test(value),
  date: (value: string) => /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toJSON()?.startsWith(value) === true,
} as const;

/** One column of the order, or an expression an index holds. Together the keys of a list must name one row. */
export type PageKey = readonly [column: AnyPgColumn | SQL, type: keyof typeof KEYS];

function readCursor(cursor: string, list: string, keys: readonly PageKey[]): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    parsed = undefined;
  }
  if (Array.isArray(parsed)) {
    const [from, ...values] = parsed as readonly unknown[];
    const fits = values.length === keys.length && values.every((value, index) => typeof value === "string" && KEYS[keys[index]![1]](value));
    if (from === list && fits) {
      return values as string[];
    }
  }
  throw new FieldConflictError("cursor", "This cursor is not from this list. Start again without one");
}

/** What a paged query adds to its select. `position` must be selected under that name; `page` takes it out again. */
export interface Paging {
  readonly after: SQL | undefined;
  readonly orderBy: SQL[];
  /** One more than asked for, which tells whether another page follows. */
  readonly limit: number;
  readonly position: SQL<string[]>;
  page<T extends { readonly position: readonly string[] }>(rows: readonly T[]): Page<Omit<T, "position">>;
}

export function paging(list: string, keys: readonly PageKey[], direction: "asc" | "desc", request: PageRequest): Paging {
  const columns = sql.join(keys.map(([column]) => sql`${column}`), sql`, `);
  const values = request.cursor === undefined ? undefined : readCursor(request.cursor, list, keys);
  const start = values && sql.join(values.map((value, index) => sql`${value}::${sql.raw(keys[index]![1])}`), sql`, `);
  return {
    after: start && sql`(${columns}) ${sql.raw(direction === "asc" ? ">" : "<")} (${start})`,
    orderBy: keys.map(([column]) => (direction === "asc" ? asc(column) : desc(column))),
    limit: request.limit + 1,
    position: sql<string[]>`ARRAY[${sql.join(keys.map(([column]) => sql`${column}::text`), sql`, `)}]`,
    page(rows) {
      const last = rows[request.limit - 1];
      const shown = rows.slice(0, request.limit).map(({ position: _position, ...row }) => row);
      return rows.length <= request.limit || last === undefined
        ? { rows: shown }
        : { rows: shown, nextCursor: Buffer.from(JSON.stringify([list, ...last.position])).toString("base64url") };
    },
  };
}

/** The caller's company, as every query names it besides row-level security. */
export function inCompany(table: { readonly tenantId: AnyPgColumn; readonly companyId: AnyPgColumn }, ctx: Pick<SecurityContext, "tenantId" | "companyId">): SQL | undefined {
  return and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId));
}

type Keyed = { readonly tenantId: AnyPgColumn; readonly companyId: AnyPgColumn; readonly id: AnyPgColumn };

/**
 * One column of the record of `table` that `id` points to, read by its key for each row, or null when there
 * is none. A join would give the same, but PostgreSQL plans a join badly while a table has no statistics yet,
 * and reads the other table whole for every row. This is read the same way with or without them.
 */
export function valueOf<T extends AnyPgColumn>(column: T, table: Keyed, ctx: Pick<SecurityContext, "tenantId" | "companyId">, id: AnyPgColumn): SQL<T["_"]["data"] | null> {
  // Drizzle leaves the table's name off a column in some places. Then `id` would be looked for in `table` first,
  // and could be found there. So both sides are named in full: `v` is the record looked up, and `id` keeps its table.
  const v = (of: AnyPgColumn) => sql`v.${sql.identifier(of.name)}`;
  return sql`(SELECT ${v(column)} FROM ${table} v WHERE ${v(table.tenantId)} = ${ctx.tenantId} AND ${v(table.companyId)} = ${ctx.companyId} AND ${v(table.id)} = ${outer(id)})`.mapWith(column);
}

/** A column with its schema and table, wherever it is written. */
export function outer(column: AnyPgColumn): SQL {
  const { schema, name } = getTableConfig(column.table);
  return sql`${schema === undefined ? sql`` : sql`${sql.identifier(schema)}.`}${sql.identifier(name)}.${sql.identifier(column.name)}`;
}

/** The text appears in one of the columns, in any case. `%` and `_` have no special meaning. */
export function containsText(columns: readonly (AnyPgColumn | SQL)[], text: string | undefined): SQL | undefined {
  return text === undefined ? undefined : or(...columns.map((column) => sql`position(lower(${text}) in lower(${column})) > 0`));
}

/** The text is a document's number, alone or as people write it, such as "SO 12". */
export function hasNumber(column: AnyPgColumn, text: string | undefined): SQL | undefined {
  const digits = /^[a-z]*[ -]?(\d{1,18})$/i.exec(text ?? "")?.[1];
  return digits === undefined ? undefined : sql`${column} = ${digits}::bigint`;
}

/** An optional range of days, both included. */
export function betweenDays(column: AnyPgColumn, from: string | undefined, to: string | undefined): SQL | undefined {
  return and(from === undefined ? undefined : sql`${column} >= ${from}::date`, to === undefined ? undefined : sql`${column} <= ${to}::date`);
}

/** The rows under each key, in the order they came. */
export function groupRows<T>(rows: readonly T[], keyOf: (row: T) => string): ReadonlyMap<string, readonly T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [row]);
    } else {
      group.push(row);
    }
  }
  return groups;
}
