import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as webhook } from "../api/telegram.js";
import { POST as mcp } from "../api/mcp.js";
import { BRIDGE_TOOLS, bridgeMode, take } from "../lib/bridge.js";
import { _resetMemory } from "../lib/kv.js";

const sent: { method: string; body: any }[] = [];

beforeEach(() => {
  _resetMemory();
  sent.length = 0;
  for (const k of ["AGENT_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AGENT_BASE_URL", "AGENT_MODE"]) delete process.env[k];
  process.env.TELEGRAM_BOT_TOKEN = "123:abc";
  process.env.TELEGRAM_WEBHOOK_SECRET = "s3cret-s3cret";
  process.env.TELEGRAM_ALLOWED_USERS = "42";
  process.env.MCP_AUTH_TOKEN = "mcp-token-123456";
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const method = String(url).split("/").pop()!;
    sent.push({ method, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: {} }));
  });
});
afterEach(() => vi.unstubAllGlobals());

const update = (id: number, text: string) =>
  new Request("https://claw.example/api/telegram", {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "s3cret-s3cret", "content-type": "application/json" },
    body: JSON.stringify({ update_id: id, message: { message_id: id, from: { id: 42, username: "me" }, chat: { id: 42, type: "private" }, text } }),
  });

const rpc = (id: number, method: string, params: unknown = {}) =>
  new Request("https://claw.example/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: "Bearer mcp-token-123456" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

// waitUntil runs the work after the response; give it a moment.
const settle = () => new Promise((r) => setTimeout(r, 20));

describe("bridge mode", () => {
  it("is on without a model key, off with one, and AGENT_MODE decides", () => {
    expect(bridgeMode()).toBe(true);
    process.env.AGENT_API_KEY = "sk-xxxxxxxx";
    expect(bridgeMode()).toBe(false);
    process.env.AGENT_MODE = "bridge";
    expect(bridgeMode()).toBe(true);
  });

  it("queues a Telegram message for the MCP agent instead of calling a model", async () => {
    await webhook(update(1, "build me a todo app"));
    await settle();
    expect(sent.map((s) => s.method)).not.toContain("sendMessage");
    const msgs = await take();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ chatId: 42, from: "@me", text: "build me a todo app" });
  });

  it("telegram_read returns the message once, then nothing", async () => {
    await webhook(update(2, "hello agent"));
    await settle();
    const read = BRIDGE_TOOLS.find((t) => t.name === "telegram_read")!;
    expect((await read.run({})).text).toContain("hello agent");
    expect((await read.run({})).text).toBe("No new Telegram messages.");
  });

  it("telegram_read with wait picks up a message that arrives meanwhile", async () => {
    const read = BRIDGE_TOOLS.find((t) => t.name === "telegram_read")!;
    const pending = read.run({ wait: 2 }, { pollMs: 10 });
    await webhook(update(3, "late one"));
    expect((await pending).text).toContain("late one");
  });

  it("telegram_send answers in the chat that wrote last, and refuses strangers", async () => {
    await webhook(update(4, "hi"));
    await settle();
    const send = BRIDGE_TOOLS.find((t) => t.name === "telegram_send")!;
    expect((await send.run({ text: "on it" })).isError).toBeFalsy();
    expect(sent.at(-1)).toMatchObject({ method: "sendMessage", body: { chat_id: 42, text: "on it" } });
    expect((await send.run({ text: "x", chat_id: 999 })).isError).toBe(true);
  });

  it("/api/mcp lists the Telegram tools and tells the agent about them", async () => {
    const init = (await (await mcp(rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }))).json()) as any;
    expect(init.result.instructions).toContain("telegram_send");
    const list = (await (await mcp(rpc(2, "tools/list"))).json()) as any;
    expect(list.result.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["bash", "telegram_read", "telegram_send"]));
  });

  it("/new clears what the agent has not read", async () => {
    await webhook(update(5, "old"));
    await settle();
    await webhook(update(6, "/new"));
    expect(await take()).toHaveLength(0);
  });
});
