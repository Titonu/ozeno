import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, approveProposal } from "../src/api";
import { AGENT_PERMISSIONS } from "../src/screens/Agents";

afterEach(() => vi.unstubAllGlobals());

const answer = (status: number, body: unknown) => {
  const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(new Response(JSON.stringify(body), { status })));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};

describe("approving", () => {
  it("sends the version the person is looking at", async () => {
    const fetch = answer(200, { status: "approved", result: {} });
    await expect(approveProposal("p/1", 3)).resolves.toEqual({ status: "approved" });
    expect(fetch.mock.calls[0]![0]).toBe("/api/v1/proposals/p%2F1/approve");
    expect(fetch.mock.calls[0]![1].body).toBe('{"version":3}');
  });

  it("returns the new preview when the result would differ", async () => {
    answer(409, { error: "The result would differ", proposal: { id: "p" } });
    await expect(approveProposal("p", 1)).resolves.toEqual({ status: "changed", proposal: { id: "p" } });
  });

  it("does not take another refusal for a changed result", async () => {
    answer(409, { error: "This proposal is already approved" });
    await expect(approveProposal("p", 1)).rejects.toEqual(new ApiError("This proposal is already approved", 409));
  });
});

it("offers exactly the permissions the server lets an agent hold", () => {
  const source = readFileSync(new URL("../../server/src/agents.ts", import.meta.url), "utf8");
  const list = /AGENT_PERMISSIONS = \[([^\]]*)\]/.exec(source)?.[1] ?? "";
  expect(AGENT_PERMISSIONS.map(([permission]) => permission).sort()).toEqual([...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort());
});
