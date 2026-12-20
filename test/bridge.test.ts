import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as webhook } from "../api/telegram.js";
import { POST as mcp } from "../api/mcp.js";
import { BRIDGE_TOOLS, attachment, bridgeMode, nudgeTyping, replyContext, take } from "../lib/bridge.js";
import { mediaKind } from "../lib/telegram.js";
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
    expect(first.text).toMatch(/@me \(chat 42, msg \d+\): build me a todo app/);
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

  it("names every kind of attachment and keeps the replied-to text", () => {
    const base = { message_id: 7, chat: { id: 42, type: "private" } };
    expect(attachment({ ...base, voice: { file_id: "v", duration: 3 } })).toEqual({ file_id: "v", file_name: "voice-7.ogg" });
    expect(attachment({ ...base, video_note: { file_id: "n" } })?.file_name).toBe("videonote-7.mp4");
    expect(attachment({ ...base, audio: { file_id: "a", file_name: "song.mp3" } })?.file_name).toBe("song.mp3");
    expect(attachment({ ...base, text: "hi" })).toBeUndefined();
    const reply = { ...base, text: "make it blue", reply_to_message: { message_id: 3, chat: base.chat, from: { id: 1, is_bot: true }, text: "Here is the logo" } };
    expect(replyContext(reply)).toBe('(replying to your message "Here is the logo")');
  });

  it("a reply carries its context into telegram_read", async () => {
    queue.push({ update_id: 500, message: { message_id: 500, date: 1797780000, from: { id: 42, username: "me" }, chat: { id: 42, type: "private" }, text: "this one", reply_to_message: { message_id: 499, chat: { id: 42, type: "private" }, from: { id: 9, is_bot: true }, text: "Option A or B?" } } });
    const r = await tool("telegram_read").run({});
    expect(r.text).toContain('(replying to your message "Option A or B?")');
    expect(r.text).toContain("msg 500");
  });

  it("telegram_react marks the last message, telegram_send can reply to one", async () => {
    arrive("deploy it");
    const [m] = await take();
    expect((await tool("telegram_react").run({})).isError).toBeFalsy();
    expect(sent.at(-1)).toMatchObject({ method: "setMessageReaction", body: { chat_id: 42, message_id: m.messageId, reaction: [{ type: "emoji", emoji: "👀" }] } });
    await tool("telegram_send").run({ text: "done", reply_to: m.messageId });
    expect(sent.at(-1)!.body.reply_parameters).toEqual({ message_id: m.messageId, allow_sending_without_reply: true });
    expect((await tool("telegram_react").run({ chat_id: 999, message_id: 1 })).isError).toBe(true);
  });

  it("picks photo, video or document for send_file", () => {
    expect(mediaKind("shot.PNG", 1000)).toBe("photo");
    expect(mediaKind("huge.jpg", 11 << 20)).toBe("document");
    expect(mediaKind("demo.mp4", 1000)).toBe("video");
    expect(mediaKind("notes.txt", 10)).toBe("document");
  });

  it("shows typing while the agent works, at most every 4 seconds", async () => {
    await nudgeTyping(1_000_000);
    await nudgeTyping(1_001_000);
    await nudgeTyping(1_010_000);
    expect(sent.filter((s) => s.method === "sendChatAction")).toHaveLength(2);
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

describe("bridge mode: reactions, edits, recent", () => {
  it("asks Telegram for reactions and edits too", async () => {
    await take(0);
    expect(sent.find((s) => s.method === "getUpdates")!.body.allowed_updates).toEqual(["message", "edited_message", "message_reaction"]);
  });

  it("passes the user's reactions on, and ignores strangers' and bots'", async () => {
    const r = (user: any, added: string[], removed: string[] = []) =>
      queue.push({ update_id: nextId++, message_reaction: { chat: { id: 42, type: "private" }, message_id: 7, user, date: 1797780000, old_reaction: removed.map((emoji) => ({ type: "emoji", emoji })), new_reaction: added.map((emoji) => ({ type: "emoji", emoji })) } });
    r({ id: 42, username: "me" }, ["👍"]);
    r({ id: 42, username: "me" }, [], ["👍"]);
    r({ id: 99, username: "stranger" }, ["🔥"]);
    r({ id: 42, is_bot: true }, ["🔥"]);
    const msgs = await take(0);
    expect(msgs.map((m) => m.text)).toEqual(["[reacted 👍 to msg 7]", "[removed their 👍 reaction from msg 7]"]);
    expect(msgs[0].messageId).toBe(7);
  });

  it("passes edits on as edits, without running commands again", async () => {
    queue.push({ update_id: nextId++, edited_message: { message_id: 5, date: 1797780000, from: { id: 42, username: "me" }, chat: { id: 42, type: "private" }, text: "fix the bug please" } });
    queue.push({ update_id: nextId++, edited_message: { message_id: 6, date: 1797780000, from: { id: 42, username: "me" }, chat: { id: 42, type: "private" }, text: "/status" } });
    const msgs = await take(0);
    expect(msgs[0].text).toBe("(edited msg 5, now says) fix the bug please");
    expect(msgs).toHaveLength(2);
    expect(sent.some((s) => s.method === "sendMessage")).toBe(false);
  });

  it("telegram_read recent: N reads messages again that were already taken", async () => {
    arrive("first");
    arrive("second");
    arrive("third");
    expect((await tool("telegram_read").run({})).text).toContain("third");
    expect((await tool("telegram_read").run({})).text).toBe("No new Telegram messages.");
    const again = (await tool("telegram_read").run({ recent: 2 })).text;
    expect(again).toContain("second");
    expect(again).toContain("third");
    expect(again).not.toContain("first");
  });
});

