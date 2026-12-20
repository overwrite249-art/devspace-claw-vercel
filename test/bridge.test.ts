import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as webhook } from "../api/telegram.js";
import { POST as mcp } from "../api/mcp.js";
import { BRIDGE_TOOLS, bridgeMode, take } from "../lib/bridge.js";
import { _resetMemory } from "../lib/kv.js";

// A fake Telegram: a queue of updates served by getUpdates, confirmed by offset.
let queue: any[] = [];
const sent: { method: string; body: any }[] = [];

beforeEach(() => {
  _resetMemory();
  queue = [];
  sent.length = 0;
  for (const k of ["AGENT_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AGENT_BASE_URL", "AGENT_MODE"]) delete process.env[k];
  process.env.TELEGRAM_BOT_TOKEN = "123:abc";
  process.env.TELEGRAM_WEBHOOK_SECRET = "s3cret-s3cret";
  process.env.TELEGRAM_ALLOWED_USERS = "42";
  process.env.MCP_AUTH_TOKEN = "mcp-token-123456";
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const method = String(url).split("/").pop()!;
    const body = init?.body ? JSON.parse(init.body) : {};
    sent.push({ method, body });
    if (method === "getUpdates") {
      if (body.offset) queue = queue.filter((u) => u.update_id >= body.offset);
      return new Response(JSON.stringify({ ok: true, result: queue }));
    }
    return new Response(JSON.stringify({ ok: true, result: {} }));
  });
});
afterEach(() => vi.unstubAllGlobals());

let nextId = 1;
function arrive(text: string, from = 42) {
  const id = nextId++;
  queue.push({ update_id: id, message: { message_id: id, date: 1797780000, from: { id: from, username: "me" }, chat: { id: from, type: "private" }, text } });
}

const rpc = (id: number, method: string, params: unknown = {}) =>
  new Request("https://claw.example/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: "Bearer mcp-token-123456" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

const tool = (name: string) => BRIDGE_TOOLS.find((t) => t.name === name)!;

describe("bridge mode", () => {
  it("is on without a model key, off with one, and AGENT_MODE decides", () => {
    expect(bridgeMode()).toBe(true);
    process.env.AGENT_API_KEY = "sk-xxxxxxxx";
    expect(bridgeMode()).toBe(false);
    process.env.AGENT_MODE = "bridge";
    expect(bridgeMode()).toBe(true);
  });

  it("reads messages straight from Telegram, once, without Redis", async () => {
    arrive("build me a todo app");
    const first = await tool("telegram_read").run({});
    expect(first.text).toContain("@me (chat 42): build me a todo app");
    expect((await tool("telegram_read").run({})).text).toBe("No new Telegram messages.");
  });

  it("passes wait on to Telegram's long polling", async () => {
    await tool("telegram_read").run({ wait: 50 });
    expect(sent.find((s) => s.method === "getUpdates")!.body.timeout).toBe(50);
  });

  it("answers commands and strangers itself, and hands on only real messages", async () => {
    arrive("/id");
    arrive("hi", 7);
    arrive("real one");
    const msgs = await take();
    expect(msgs.map((m) => m.text)).toEqual(["real one"]);
    const texts = sent.filter((s) => s.method === "sendMessage").map((s) => s.body.text);
    expect(texts.some((t) => t.includes("user id is 42"))).toBe(true);
    expect(texts.some((t) => t.includes("private") && t.includes("7"))).toBe(true);
  });

  it("telegram_send answers the chat that wrote last, and refuses strangers", async () => {
    arrive("hi");
    await take();
    expect((await tool("telegram_send").run({ text: "on it" })).isError).toBeFalsy();
    expect(sent.at(-1)).toMatchObject({ method: "sendMessage", body: { chat_id: 42, text: "on it" } });
    expect((await tool("telegram_send").run({ text: "x", chat_id: 999 })).isError).toBe(true);
  });

  it("/api/mcp lists the Telegram tools and tells the agent about them", async () => {
    const init = (await (await mcp(rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }))).json()) as any;
    expect(init.result.instructions).toContain("telegram_send");
    const list = (await (await mcp(rpc(2, "tools/list"))).json()) as any;
    expect(list.result.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["bash", "telegram_read", "telegram_send"]));
  });

  it("a leftover webhook removes itself and leaves the update to getUpdates", async () => {
    const res = await webhook(
      new Request("https://claw.example/api/telegram", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "s3cret-s3cret", "content-type": "application/json" },
        body: JSON.stringify({ update_id: 99, message: { message_id: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "hi" } }),
      }),
    );
    expect(res.status).toBe(503);
    expect(sent.map((s) => s.method)).toContain("deleteWebhook");
  });
});
