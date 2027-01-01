import { afterEach, describe, expect, it, vi } from "vitest";
import { localToday } from "../src/dates";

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
