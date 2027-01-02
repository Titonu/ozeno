import { z } from "zod";

/**
 * Input fields the actions share. Money and quantities are text: a JSON number would lose digits.
 * Every field says what it means and in which unit, because an agent has only these words to go by
 * (specs/mcp-server.spec.md §5). A field that needs more than the shared words adds its own.
 */

/** Chosen by the caller, so sending the same request twice cannot create the record twice. */
export const newId = z.uuid().toLowerCase().optional().describe("Leave out. Only for callers that choose the new record's id themselves, as a UUID.");
export const recordId = z.string().min(1).max(200);
const withMore = (words: string, more?: string): string => (more === undefined ? words : `${words} ${more}`);
/** `from` is the MCP tool that gives the id. */
export const idWords = (what: string, from: string, more?: string): string => withMore(`Id of ${what}, from ${from}.`, more);
/** The id of an existing record, such as `idOf("the sales order", "crm.order.list")`. */
export const idOf = (what: string, from: string, more?: string) => recordId.describe(idWords(what, from, more));
export const text = (max: number) => z.string().trim().min(1).max(max);
export const isoDate = z.iso.date().describe("A date as YYYY-MM-DD.");
export const dateOf = (what: string) => z.iso.date().describe(`${what}, as YYYY-MM-DD.`);
export const quantity = z
  .string()
  .regex(/^(?!0+(?:\.0+)?$)\d{1,14}(?:\.\d{1,6})?$/)
  .describe('How many, in the product\'s own unit, as decimal text above zero, such as "2" or "1.5".');
/** A stock level, which may be zero. */
export const level = z.string().regex(/^\d{1,14}(?:\.\d{1,6})?$/);
export const levelWords = (what: string): string => `${what}, in the product's own unit, as decimal text, such as "0" or "12.5".`;
const MINOR = "in the smallest unit of the company's currency, as digits only. With two decimals, \"1250\" is 12.50.";
/** Whole units of the currency's smallest part, such as cents. */
export const minorUnits = z.string().regex(/^\d{1,20}$/).describe(`An amount ${MINOR}`);
export const positiveMinorUnits = z.string().regex(/^(?!0+$)\d{1,20}$/).describe(`An amount above zero, ${MINOR}`);
/** An amount with its own words, such as `priceOf("Price of one unit before tax and discount")`. */
export const amountOf = <T extends z.ZodType>(schema: T, what: string): T => schema.describe(`${what}, ${MINOR}`);
/** Hundredths of a percent, from 0 to 100%. */
export const basisPoints = z.number().int().min(0).max(10_000);
export const percentOf = (what: string, more?: string) => basisPoints.describe(withMore(`${what}, in hundredths of a percent: 1100 is 11%.`, more));
export const linesOf = <T extends z.ZodType>(line: T, min = 1) =>
  z.array(line).min(min).max(200).describe(`The lines, in order. At least ${min === 1 ? "one" : min}, at most 200.`);
