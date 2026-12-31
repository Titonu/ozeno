import { env } from "node:process";
import { serve } from "@hono/node-server";
import { createOzenoApp } from "./index.js";

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) {
    return 4000;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return 4000;
  }
  return parsed;
}

const port = parsePort(env["PORT"]);
const allowCorsOrigin = env["CORS_ORIGIN"] ?? "http://localhost:5173";

const { app } = createOzenoApp({ allowCorsOrigin });

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Ozeno API server listening on http://localhost:${info.port}`);
});
