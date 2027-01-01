import { afterEach, describe, expect, it, vi } from "vitest";
import { dayAfter, localToday, periodName } from "../src/dates";
import { bpsToPercent, percentToBps } from "../src/percent";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("localToday", () => {
  const instant = new Date("2026-12-31T20:00:00Z");

  it("gives the day where the user is, not the UTC day", () => {
    vi.stubEnv("TZ", "Asia/Jakarta");
    expect(localToday(instant)).toBe("2027-01-01");
    vi.stubEnv("TZ", "America/New_York");
    expect(localToday(instant)).toBe("2026-12-31");
  });

  it("pads the month and day", () => {
    expect(localToday(new Date(2027, 2, 5))).toBe("2027-03-05");
  });
});

describe("periods", () => {
  it("are named after their month only when they are exactly that month", () => {
    expect(periodName({ startDate: "2028-02-01", endDate: "2028-02-29" })).toBe("February 2028");
    expect(periodName({ startDate: "2027-02-01", endDate: "2027-02-27" })).toBe("2027-02-01 to 2027-02-27");
    expect(periodName({ startDate: "2026-01-01", endDate: "2026-12-31" })).toBe("2026-01-01 to 2026-12-31");
  });

  it("follow on from the day before", () => {
    expect(dayAfter("2026-12-31")).toBe("2027-01-01");
    expect(dayAfter("2028-02-28")).toBe("2028-02-29");
  });
});

describe("percentages", () => {
  it("become basis points exactly, or nothing at all", () => {
    for (const bps of [0, 1, 10, 29, 100, 250, 1005, 10_000]) {
      expect(percentToBps(bpsToPercent(bps)), String(bps)).toBe(bps);
    }
    expect(bpsToPercent(250)).toBe("2.5");
    for (const text of ["", "-1", "100.01", "1.005", "1,5", "abc", "1e1"]) {
      expect(percentToBps(text), text).toBeNull();
    }
  });
});
