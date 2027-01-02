import { z } from "zod";

/** Input fields the actions share. Money and quantities are text: a JSON number would lose digits. */

/** Chosen by the caller, so sending the same request twice cannot create the record twice. */
export const newId = z.uuid().toLowerCase().optional();
export const recordId = z.string().min(1).max(200);
export const text = (max: number) => z.string().trim().min(1).max(max);
export const isoDate = z.iso.date();
export const quantity = z.string().regex(/^(?!0+(?:\.0+)?$)\d{1,14}(?:\.\d{1,6})?$/);
/** Whole units of the currency's smallest part, such as cents. */
export const minorUnits = z.string().regex(/^\d{1,20}$/);
export const positiveMinorUnits = z.string().regex(/^(?!0+$)\d{1,20}$/);
/** Hundredths of a percent, from 0 to 100%. */
export const basisPoints = z.number().int().min(0).max(10_000);
export const linesOf = <T extends z.ZodType>(line: T, min = 1) => z.array(line).min(min).max(200);
