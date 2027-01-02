import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { env } from "node:process";

/**
 * A headless Chrome, driven over its own debugging protocol, so that no package is needed for it. GitHub's runners
 * have Chrome. CHROME_PATH names another one.
 */

const PLACES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

/** Undefined when this machine has none. CI must have one: there the test fails and is never skipped. */
export function findChrome(): string | undefined {
  const found = [env["CHROME_PATH"], ...PLACES].find((place) => place !== undefined && place !== "" && existsSync(place));
  if (found === undefined && env["CI"] !== undefined) {
    throw new Error("No Chrome was found, so the content policy cannot be tested. Set CHROME_PATH");
  }
  return found;
}

export interface Page {
  /** Opens an address and waits until the page has loaded. */
  readonly open: (url: string) => Promise<void>;
  /** Runs an expression in the page and returns its value. */
  readonly run: <T>(expression: string) => Promise<T>;
  /** Calls a function, given as its source, in the page. The values travel beside the code and never become code. */
  readonly call: <T>(source: string, ...values: readonly string[]) => Promise<T>;
  /** Registers a script that runs in every page before its own scripts. */
  readonly before: (script: string) => Promise<void>;
  /** What the browser itself reported: refused files, script errors. */
  readonly errors: readonly string[];
  readonly close: () => Promise<void>;
}

interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message: string };
}

async function eventually<T>(look: () => Promise<T | undefined>, what: string): Promise<T> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const found = await look().catch(() => undefined);
    if (found !== undefined) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Chrome: ${what} did not happen within 15 seconds`);
}

export async function openChrome(program: string): Promise<Page> {
  const profile = await mkdtemp(path.join(os.tmpdir(), "ozeno-chrome-"));
  const chrome = spawn(
    program,
    // The runner's kernel refuses Chrome's own sandbox. Only our own page is opened.
    ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--disable-extensions", "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { stdio: "ignore" },
  );
  const ended = new Promise<void>((resolve) => chrome.once("exit", () => resolve()));
  const close = async () => {
    chrome.kill();
    await ended;
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };

  try {
    const port = await eventually(async () => (await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0] || undefined, "the start");
    const target = await eventually(
      async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[]).find(({ type }) => type === "page"),
      "the first page",
    );
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("Chrome refused the connection")), { once: true });
    });

    let next = 0;
    const waiting = new Map<number, { readonly answered: (result: Record<string, unknown>) => void; readonly failed: (error: Error) => void }>();
    const errors: string[] = [];
    let loaded = () => undefined as void;
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as Message;
      if (message.id !== undefined) {
        const request = waiting.get(message.id);
        waiting.delete(message.id);
        if (request !== undefined && message.error !== undefined) {
          request.failed(new Error(`Chrome: ${message.error.message}`));
        } else if (request !== undefined) {
          request.answered(message.result ?? {});
        }
      } else if (message.method === "Page.loadEventFired") {
        loaded();
      } else if (message.method === "Log.entryAdded") {
        const entry = message.params?.["entry"] as { level: string; text: string; url?: string };
        if (entry.level === "error") {
          errors.push(`${entry.text} ${entry.url ?? ""}`.trim());
        }
      } else if (message.method === "Runtime.exceptionThrown") {
        errors.push(JSON.stringify(message.params));
      }
    });
    const send = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = ++next;
        waiting.set(id, { answered: resolve, failed: reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    await Promise.all(["Page.enable", "Runtime.enable", "Log.enable"].map((method) => send(method)));

    const valueOf = <T,>(answer: Record<string, unknown>): T => {
      const { result, exceptionDetails } = answer as { result: { value: T }; exceptionDetails?: unknown };
      if (exceptionDetails !== undefined) {
        throw new Error(`In the page: ${JSON.stringify(exceptionDetails)}`);
      }
      return result.value;
    };

    return {
      errors,
      close,
      open: async (url) => {
        const done = new Promise<void>((resolve) => {
          loaded = resolve;
        });
        await send("Page.navigate", { url });
        await done;
      },
      before: async (source) => {
        await send("Page.addScriptToEvaluateOnNewDocument", { source });
      },
      run: async <T,>(expression: string): Promise<T> => valueOf<T>(await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })),
      call: async <T,>(source: string, ...values: readonly string[]): Promise<T> => {
        const { result } = (await send("Runtime.evaluate", { expression: "globalThis" })) as { result: { objectId: string } };
        return valueOf<T>(await send("Runtime.callFunctionOn", { functionDeclaration: source, objectId: result.objectId, arguments: values.map((value) => ({ value })), awaitPromise: true, returnByValue: true }));
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
