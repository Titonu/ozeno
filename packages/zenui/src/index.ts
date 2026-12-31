/**
 * @ozeno/zenui — MIT-Licensed Design Tokens & Epistemic Helpers
 *
 * Contract source of truth: specs/web.spec.md
 * Boundary rule: ZERO imports from packages/kernel, modules, apps, or enterprise.
 */

export type EpistemicState = "ozeno_jade" | "zenith_indigo";

export type GridDensity = "compact" | "default" | "comfortable";

export type ThemeMode = "dark" | "light";

export interface EpistemicTokenSpec {
  readonly state: EpistemicState;
  readonly label: string;
  readonly solidVar: string;
  readonly bgVar: string;
  readonly borderVar: string;
  readonly textVar: string;
}

const SIGNED_INT_REGEX = /^-?\d+$/;
const ISO_CURRENCY_REGEX = /^[A-Z]{3}$/;

function insertThousandsCommas(digits: string): string {
  const parts: string[] = [];
  let end = digits.length;
  while (end > 3) {
    parts.push(digits.slice(end - 3, end));
    end -= 3;
  }
  parts.push(digits.slice(0, end));
  parts.reverse();
  return parts.join(",");
}

export function formatMinorUnits(
  minorUnitsStr: string,
  currency: string,
  scale = 2,
): string {
  if (!SIGNED_INT_REGEX.test(minorUnitsStr)) {
    throw new Error(
      `formatMinorUnits expects a signed integer string, got "${minorUnitsStr}"`,
    );
  }
  if (!Number.isInteger(scale) || scale < 0 || scale > 6) {
    throw new Error(`scale must be an integer between 0 and 6, got ${scale}`);
  }
  const trimmedCurrency = currency.trim().toUpperCase();
  if (!ISO_CURRENCY_REGEX.test(trimmedCurrency)) {
    throw new Error(
      `currency must be a 3-letter ISO-4217 code, got "${currency}"`,
    );
  }

  const isNegative = minorUnitsStr.startsWith("-");
  const unsignedRaw = isNegative ? minorUnitsStr.slice(1) : minorUnitsStr;
  // Normalize leading zeros using BigInt so exact integer value is preserved
  const normalized = BigInt(unsignedRaw).toString();
  const isZero = normalized === "0";
  const padded =
    scale === 0 ? normalized : normalized.padStart(scale + 1, "0");

  const intPart = scale === 0 ? padded : padded.slice(0, padded.length - scale);
  const fracPart = scale === 0 ? "" : padded.slice(padded.length - scale);
  const formattedInt = insertThousandsCommas(intPart);
  const amount = scale === 0 ? formattedInt : `${formattedInt}.${fracPart}`;
  const sign = isNegative && !isZero ? "-" : "";

  if (trimmedCurrency === "USD") {
    return `${sign}$${amount}`;
  }
  return `${sign}${trimmedCurrency} ${amount}`;
}

export function formatBps(bps: number): string {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new Error(`bps must be an integer between 0 and 10000, got ${bps}`);
  }
  const value = BigInt(bps);
  const whole = value / 100n;
  const frac = (value % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}%`;
}

export function getEpistemicTokenSpec(state: EpistemicState): EpistemicTokenSpec {
  if (state === "ozeno_jade") {
    return Object.freeze({
      state: "ozeno_jade",
      label: "Committed Truth",
      solidVar: "var(--oz-truth-solid)",
      bgVar: "var(--oz-truth-subtle-bg)",
      borderVar: "var(--oz-truth-border)",
      textVar: "var(--oz-truth-text)",
    });
  }
  return Object.freeze({
    state: "zenith_indigo",
    label: "AI Staged (SAVEPOINT)",
    solidVar: "var(--oz-agent-solid)",
    bgVar: "var(--oz-agent-subtle-bg)",
    borderVar: "var(--oz-agent-border)",
    textVar: "var(--oz-agent-text)",
  });
}

export function getGridDensityHeightPx(density: GridDensity): number {
  switch (density) {
    case "compact":
      return 32;
    case "default":
      return 40;
    case "comfortable":
      return 48;
  }
}
