import { createServer, type Server } from "node:http";
import { getRequestListener, RequestError } from "@hono/node-server";
import { answerHeaders } from "./headers.js";

/**
 * The HTTP server around the app. A request whose address or host makes no sense never reaches the app, so its refusal
 * gets the headers here. Node itself still answers bytes that are no HTTP at all, with an empty 400.
 */
export function httpServer(fetch: Parameters<typeof getRequestListener>[0], publicOrigin: string | undefined): Server {
  const errorHandler = (error: unknown) => new Response(null, { status: error instanceof RequestError ? 400 : 500, headers: answerHeaders("/api", publicOrigin) });
  const answer = getRequestListener(fetch, { errorHandler });
  return createServer((incoming, outgoing) => void answer(incoming, outgoing));
}
