/** The headers of every answer (specs/assurance.spec.md §5). */

/**
 * Everything comes from the app's own origin. No inline script or style, and no `eval`: the web app needs neither.
 * React sets its few style values through the DOM, which a policy does not limit.
 */
const CONTENT_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const ALWAYS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CONTENT_POLICY,
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

const ONE_YEAR = 365 * 24 * 60 * 60;

/** `path` as the router read it. Answers of the API and of /mcp hold company data, so no browser or proxy may keep them. */
export function answerHeaders(path: string, publicOrigin: string | undefined): Readonly<Record<string, string>> {
  const holdsData = path === "/api" || path.startsWith("/api/") || path === "/mcp";
  return {
    ...ALWAYS,
    ...(holdsData ? { "Cache-Control": "no-store" } : {}),
    ...(publicOrigin?.startsWith("https://") === true ? { "Strict-Transport-Security": `max-age=${ONE_YEAR}` } : {}),
  };
}
