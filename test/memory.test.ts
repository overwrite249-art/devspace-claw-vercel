import { beforeEach, describe, expect, it } from "vitest";
import { POST } from "../api/mcp.js";
import { _resetMemory } from "../lib/kv.js";
import { _resetMemoryClient, forget, memoryBrief, recall, remember } from "../lib/memory.js";
import { runTool } from "../lib/tools.js";

const noBox = { box: {} as any };

beforeEach(() => {
  delete process.env.MONGODB_URI;
  delete process.env.KV_REST_API_URL;
  _resetMemory();
  _resetMemoryClient();
  process.env.MCP_AUTH_TOKEN = "mcp-token-123456";
});

describe("memory (key-value fallback)", () => {
  it("starts with the pinned Telegram loop note", async () => {
    const list = await recall();
    expect(list[0].id).toBe("m_telegram_loop");
    expect(list[0].pinned).toBe(true);
    expect(list[0].text).toContain("wait: 50");
  });

  it("saves, finds by every word and tag, updates in place and forgets", async () => {
    const a = await remember({ text: "User prefers dark themes and plain designs", tags: ["Prefs"] });
    await remember({ text: "rizzai mail runs on Cloudflare Workers", tags: ["projects"] });
    expect((await recall({ query: "dark plain" })).map((m) => m.id)).toEqual([a.id]);
    expect((await recall({ query: "dark cloudflare" }))).toEqual([]);
    expect((await recall({ tag: "prefs" })).map((m) => m.id)).toEqual([a.id]);
    const b = await remember({ id: a.id, text: "User prefers dark themes, no purple", pinned: true });
    expect(b.id).toBe(a.id);
    expect(b.tags).toEqual(["prefs"]);
    const all = await recall();
    expect(all.filter((m) => m.id === a.id)).toHaveLength(1);
    expect(all.slice(0, 2).every((m) => m.pinned)).toBe(true);
    expect(await forget(a.id)).toBe(true);
    expect(await forget(a.id)).toBe(false);
    await expect(remember({ id: "m_missing", text: "x" })).rejects.toThrow("no memory");
  });

  it("is reachable through the tools", async () => {
    const saved = await runTool("memory_save", { text: "Deploy rizzai mail with versions + deployments API", tags: ["howto"] }, noBox);
    expect(saved.isError).toBeFalsy();
    const id = /Saved (m_\w+)/.exec(saved.text)![1];
    expect((await runTool("memory_read", { query: "deployments" }, noBox)).text).toContain(id);
    expect((await runTool("memory_save", { text: "" }, noBox)).isError).toBe(true);
    expect((await runTool("memory_forget", { id }, noBox)).text).toContain("Forgot");
  });

  it("puts the memories into the MCP instructions on initialize", async () => {
    await remember({ text: "Call the user bro", pinned: true });
    const res = await POST(
      new Request("https://claw.example/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer mcp-token-123456" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
      }),
    );
    const body = (await res.json()) as { result: { instructions: string } };
    expect(body.result.instructions).toContain("memory_read");
    expect(body.result.instructions).toContain("Call the user bro");
    expect(body.result.instructions).toContain("wait: 50");
    expect(await memoryBrief()).toContain("Call the user bro");
  });
});
