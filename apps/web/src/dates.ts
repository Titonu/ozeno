/** Today as YYYY-MM-DD in the user's own time zone. `toISOString` would give the UTC day instead. */
export function localToday(now: Date = new Date()): string {
  const year = now.getFullYear().toString().padStart(4, "0");
  const month = (now.getMonth() + 1).toString().padStart(2, "0");
  const day = now.getDate().toString().padStart(2, "0");
  return `${year}-${month}-${day}`;
}
