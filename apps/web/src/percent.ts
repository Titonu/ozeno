/** "2.5" as 250 basis points, exactly, or null when it is not a percentage from 0 to 100 with at most 2 decimals. */
export function percentToBps(text: string): number | null {
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (match === null) {
    return null;
  }
  const bps = Number(`${match[1]}${(match[2] ?? "").padEnd(2, "0")}`);
  return bps <= 10_000 ? bps : null;
}

/** 250 as "2.5". */
export function bpsToPercent(bps: number): string {
  const digits = String(bps).padStart(3, "0");
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`.replace(/\.?0+$/, "") || "0";
}
