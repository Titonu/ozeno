/** Today as YYYY-MM-DD in the user's own time zone. `toISOString` would give the UTC day instead. */
export function localToday(now: Date = new Date()): string {
  const year = now.getFullYear().toString().padStart(4, "0");
  const month = (now.getMonth() + 1).toString().padStart(2, "0");
  const day = now.getDate().toString().padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** "January" for "01". */
export function monthName(month: string): string {
  return new Date(`2000-${month}-01T00:00:00Z`).toLocaleString("en-GB", { month: "long", timeZone: "UTC" });
}

/** "January 2027" for a whole calendar month, otherwise both dates. */
export function periodName({ startDate, endDate }: { readonly startDate: string; readonly endDate: string }): string {
  const [year = "", month = "", day] = startDate.split("-");
  const lastDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  return day === "01" && endDate === `${year}-${month}-${lastDay}` ? `${monthName(month)} ${year}` : `${startDate} to ${endDate}`;
}

/** The day after an ISO date. */
export function dayAfter(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
