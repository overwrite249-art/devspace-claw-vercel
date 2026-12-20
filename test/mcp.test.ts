import { beforeEach, describe, expect, it } from "vitest";
import { POST } from "../api/mcp.js";

const rpc = (body: unknown, token?: string) =>
  new Request("https://claw.example/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  process.env.MCP_AUTH_TOKEN = "mcp-token-123456";
});

describe("/api/mcp", () => {
  it("needs the bearer token", async () => {
    expect((await POST(rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).status).toBe(401);
    expect((await POST(rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "wrong"))).status).toBe(401);
  });

  it("lists the sandbox tools", async () => {
    const init = await POST(
      rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, "mcp-token-123456"),
    );
    expect(init.status).toBe(200);
    const res = await POST(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, "mcp-token-123456"));
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["bash", "read", "write", "edit", "send_file"]));
  });
});
