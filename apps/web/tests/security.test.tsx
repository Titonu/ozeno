import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, confirmOwnResets, fetchOwnResets, fetchSecurityEvents, login, type WorkspaceDto } from "../src/api";
import { emptyList } from "../src/loading";
import { signInError } from "../src/screens/Login";
import { ResetListView, ResetNoticeView } from "../src/screens/PasswordResets";
import { Settings } from "../src/screens/Settings";
import { SecurityEventsView } from "../src/screens/SecurityEvents";
import { browserInWords, eventInWords, whoInWords, type PasswordResetDto, type SecurityEventDto } from "../src/security";

const none = () => undefined;
const reset = (id: string, more: Partial<PasswordResetDto> = {}): PasswordResetDto => ({ id, at: "2027-01-02T03:04:00.000Z", by: "link", madeBy: "sari@contoh.example", confirmed: false, ...more });
const ready = (value: readonly PasswordResetDto[]) => ({ status: "ready", value, reloading: false }) as const;

describe("I-ASR-22: what a member reads about resets of their password", () => {
  const notice = (rows: readonly PasswordResetDto[]) => renderToStaticMarkup(<ResetNoticeView unseen={rows} failure={null} onConfirm={none} />);
  const list = (rows: readonly PasswordResetDto[]) => renderToStaticMarkup(<ResetListView state={ready(rows)} />);

  it("says who made it until it is confirmed, and then only the list does", () => {
    expect(notice([reset("2")])).toContain("Somebody else reset your password");
    expect(notice([reset("2")])).toContain("with a link made by sari@contoh.example");
    expect(notice([])).toBe("");
    expect(list([reset("2", { confirmed: true })])).toContain("With a link made by sari@contoh.example");
  });

  it("names every one of them, the command line included", () => {
    const shown = notice([reset("3", { by: "command_line", madeBy: null }), reset("2")]);
    expect(shown).toContain("from the server&#x27;s command line");
    expect(shown).toContain("sari@contoh.example");
  });

  it("says when there are none, and when they could not be read", () => {
    expect(list([])).toContain("None in the last 400 days");
    expect(renderToStaticMarkup(<ResetListView state={{ status: "failed", error: new Error("x") }} />)).toContain("Could not be loaded");
  });
});

describe("security events in words", () => {
  const event = (action: string, more: Partial<SecurityEventDto> = {}): SecurityEventDto => ({ id: "1", at: "2027-01-02T03:04:00.000Z", action, email: "rina@contoh.example", actor: null, agent: null, address: "203.0.113.5", userAgent: null, permission: null, route: null, ...more });

  it.each([
    ["login", "Signed in"],
    ["login_waiting", "Tried again too soon after a wrong password"],
    ["invited:viewer", "Invited as viewer"],
    ["member_role:removed", "Removed from the company"],
    ["member_role:owner", "Role set to owner"],
    ["agent_created:0b6f", "Agent created"],
    ["logout", "Signed out"],
  ])("%s reads %s", (action, words) => {
    expect(eventInWords(event(action))).toBe(words);
  });

  it("says what was not allowed, and who did what to whom", () => {
    expect(eventInWords(event("permission_refused", { permission: "accounting:close_period" }))).toBe("Not allowed: accounting close period");
    expect(whoInWords(event("login", { actor: "rina@contoh.example" }))).toBe("rina@contoh.example");
    expect(whoInWords(event("reset_link_created", { actor: "sari@contoh.example" }))).toBe("rina@contoh.example, by sari@contoh.example");
    expect(whoInWords(event("permission_refused", { agent: "Scout" }))).toBe("Agent Scout, for rina@contoh.example");
    const revoked = event("agent_revoked:0b6f", { agent: "Scout", actor: "rina@contoh.example" });
    expect([eventInWords(revoked), whoInWords(revoked)]).toEqual(["Agent revoked: Scout", "rina@contoh.example"]);
  });

  it("names common browsers and shows anything else as it was sent", () => {
    expect(browserInWords("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0")).toBe("Edge on Windows");
    expect(browserInWords("Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1")).toBe("Safari on iOS");
    expect(browserInWords("curl/8.9")).toBe("curl/8.9");
  });

  it("lists them in a table that stacks on a phone, and never runs what a caller sent", () => {
    const rows = [event("login_failed", { userAgent: "<script>alert(1)</script>" })];
    const shown = renderToStaticMarkup(<SecurityEventsView state={{ ...emptyList({}, false), rows, loaded: true, hasMore: true }} onMore={none} onRetry={none} />);
    expect(shown).toContain("oz-table--stack");
    expect(shown).toContain("Show more");
    expect(shown).toContain("&lt;script&gt;");
    expect(shown).not.toContain("<script>");
  });
});

describe("where a person meets them", () => {
  const settings = (...permissions: string[]) =>
    renderToStaticMarkup(
      <Settings
        workspace={{ needsSetup: true, tooLong: [] } as unknown as WorkspaceDto}
        version={0}
        can={(permission) => permissions.includes(permission)}
        onSaved={() => Promise.resolve()}
      />,
    );

  it("I-ASR-11: shows the events in Settings to whoever manages members, and to nobody else", () => {
    expect(settings("members:manage")).toContain("Security events");
    expect(settings("accounting:read")).not.toContain("Security events");
  });

  // The app itself needs a browser, so this reads what it mounts.
  it("I-ASR-22: the app shows the notice above every page and the list in the account panel", () => {
    const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toMatch(/<main className="oz-content">\s*<WaitingNotice \/>\s*<ResetNotice [^>]*notices=\{me\.resetNotices\}/);
    expect(app).toMatch(/<Account[^]*?<ResetList [^]*?onSignOut/);
  });
});

describe("what is asked of the server", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const answers = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status, headers }));
    vi.stubGlobal("fetch", fetchMock);
  };
  afterEach(() => vi.unstubAllGlobals());

  it("I-ASR-05: says at once how long sign-in has to wait, and does not try again by itself", async () => {
    answers(429, { error: "Too many failed sign-ins. Try again in 2 seconds" }, { "retry-after": "2" });
    const refused = await login("rina@contoh.example", "wrong").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiError);
    expect(signInError(refused)).toBe("Too many failed sign-ins. Try again in 2 seconds");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads the resets, confirms up to one of them, and pages the events by the last one shown", async () => {
    answers(200, { resets: [reset("2")] });
    expect(await fetchOwnResets()).toEqual([reset("2")]);
    await confirmOwnResets("2");
    await fetchSecurityEvents({}, { limit: 50 });
    await fetchSecurityEvents({}, { limit: 50, cursor: "41" });
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(["/api/v1/auth/resets", "/api/v1/auth/resets/confirm", "/api/v1/security-events?limit=50", "/api/v1/security-events?limit=50&before=41"]);
    expect(fetchMock.mock.calls[1]![1]?.body).toBe('{"upTo":"2"}');
  });
});
