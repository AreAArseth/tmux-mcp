/// <reference types="vitest" />

import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { makeToolsStrict, suggestParameter } from "../src/strict.js";

async function connect(strict: boolean) {
  const server = new McpServer({ name: "t", version: "0" });
  const seen: unknown[] = [];
  server.tool(
    "wait-command-completion",
    "wait",
    {
      commandId: z.string(),
      timeoutMs: z.number().int().positive().optional(),
    },
    async (args) => {
      seen.push(args);
      return { content: [{ type: "text", text: "ok" }] };
    }
  );
  server.tool("list-sessions", "no params", async () => ({ content: [{ type: "text", text: "ok" }] }));
  if (strict) makeToolsStrict(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, seen };
}

describe("unknown tool parameters are rejected", () => {
  it("control: without the fix an unknown key is silently dropped", async () => {
    const { client, seen } = await connect(false);
    await client.callTool({ name: "wait-command-completion", arguments: { commandId: "c1", timeout: "900" } });
    expect(seen).toEqual([{ commandId: "c1" }]);
  });

  it("rejects `timeout` and suggests `timeoutMs`", async () => {
    const { client, seen } = await connect(true);
    const call = client.callTool({ name: "wait-command-completion", arguments: { commandId: "c1", timeout: "900" } });
    await expect(call).rejects.toThrow(/Unknown parameter 'timeout'; did you mean 'timeoutMs'\?/);
    await expect(call).rejects.toThrow(/accepts: commandId, timeoutMs/);
    expect(seen).toEqual([]);
  });

  it("still accepts valid calls and keeps other validation errors", async () => {
    const { client, seen } = await connect(true);
    const ok = await client.callTool({ name: "wait-command-completion", arguments: { commandId: "c1", timeoutMs: 900000 } });
    expect(ok.isError).toBeFalsy();
    expect(seen).toEqual([{ commandId: "c1", timeoutMs: 900000 }]);
    await expect(
      client.callTool({ name: "wait-command-completion", arguments: { commandId: "c1", timeoutMs: "900" } })
    ).rejects.toThrow(/Expected number/);
  });

  it("advertises additionalProperties: false", async () => {
    const { client } = await connect(true);
    const { tools } = await client.listTools();
    const wait = tools.find((t) => t.name === "wait-command-completion")!;
    expect((wait.inputSchema as any).additionalProperties).toBe(false);
  });

  it("suggests nothing for an unrelated name", () => {
    expect(suggestParameter("banana", ["commandId", "timeoutMs"])).toBeUndefined();
    expect(suggestParameter("shellType", ["type", "paneId"])).toBeUndefined();
    expect(suggestParameter("pane_id", ["type", "paneId"])).toBe("paneId");
  });
});
