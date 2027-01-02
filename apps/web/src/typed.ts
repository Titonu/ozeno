import { ApiError } from "./api";
import { percentToBps } from "./percent";

/** Reads what people type into exact text for the server. Nothing here is ever a floating-point number. */

const GROUPED = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/;

/** "1,200.50" as "1200.50", or null when it is not a plain positive decimal. */
function plainDecimal(text: string, places: number): string | null {
  const match = GROUPED.exec(text.trim());
  return match === null || (match[1]?.length ?? 0) > places ? null : text.trim().replaceAll(",", "");
}

/** A quantity above zero with at most 6 decimals. */
export function typedQuantity(text: string): string | null {
  const plain = plainDecimal(text, 6);
  return plain === null || !/[1-9]/.test(plain) || plain.split(".")[0]!.length > 14 ? null : plain;
}

/** A stock level: as a quantity, and zero is allowed. */
export function typedLevel(text: string): string | null {
  const plain = plainDecimal(text, 6);
  return plain === null || plain.split(".")[0]!.length > 14 ? null : plain;
}

/** "1,200.5" as "120050" when the currency has 2 decimals. */
export function typedAmount(text: string, scale: number): string | null {
  const plain = plainDecimal(text, scale);
  if (plain === null) {
    return null;
  }
  const [whole = "", fraction = ""] = plain.split(".");
  const minor = BigInt(whole + fraction.padEnd(scale, "0")).toString();
  return minor.length > 20 ? null : minor;
}

/** Reads the fields of one form and collects what is wrong, so every mistake is marked at once. */
export class Typed {
  readonly #wrong: Record<string, string> = {};
  readonly #scale: number;

  constructor(scale: number) {
    this.#scale = scale;
  }

  #read<T>(field: string, value: T | null, help: string, otherwise: T): T {
    if (value === null) {
      this.#wrong[field] = help;
      return otherwise;
    }
    return value;
  }

  quantity(field: string, text: string): string {
    return this.#read(field, typedQuantity(text), "Use a number above zero", "");
  }

  level(field: string, text: string): string {
    return this.#read(field, typedLevel(text), "Use a number, zero or more", "");
  }

  amount(field: string, text: string, positive = false): string {
    const minor = typedAmount(text, this.#scale);
    return this.#read(field, positive && minor === "0" ? null : minor, positive ? "Use an amount above zero, such as 1,200.50" : "Use an amount such as 1,200.50", "");
  }

  percent(field: string, text: string): number {
    return this.#read(field, percentToBps(text), "Use 0 to 100, with at most 2 decimals", 0);
  }

  wrong(field: string, why: string): void {
    this.#wrong[field] = why;
  }

  /** Stops the form before anything is sent when a field could not be read. */
  check(): void {
    if (Object.keys(this.#wrong).length > 0) {
      throw new ApiError("Some values are missing or not valid. Check them and save again.", 400, undefined, this.#wrong);
    }
  }
}
