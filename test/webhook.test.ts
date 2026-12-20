import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../api/telegram.js";
import { _resetMemory } from "../lib/kv.js";

const sent: { method: string; body: any }[] = [];

beforeEach(() => {
  _resetMemory();
  sent.length = 0;
  process.env.TELEGRAM_BOT_TOKEN = "123:abc";
  process.env.TELEGRAM_WEBHOOK_SECRET = "s3cret-s3cret";
  process.env.TELEGRAM_ALLOWED_USERS = "42";
  process.env.AGENT_MODE = "claw";
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const method = String(url).split("/").pop()!;
    sent.push({ method, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: {} }));
  });
});
afterEach(() => vi.unstubAllGlobals());

function update(id: number, from: number, text: string, secret = "s3cret-s3cret") {
  return new Request("https://claw.example/api/telegram", {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": secret, "content-type": "application/json" },
    body: JSON.stringify({ update_id: id, message: { message_id: id, from: { id: from }, chat: { id: from, type: "private" }, text } }),
  });
}

describe("the webhook", () => {
  it("refuses a request without the secret", async () => {
    expect((await POST(update(1, 42, "hi", "wrong"))).status).toBe(403);
  });

  it("tells a stranger their id, once", async () => {
    await POST(update(2, 7, "hi"));
    await POST(update(3, 7, "hi again"));
    expect(sent).toHaveLength(1);
    expect(sent[0].body.text).toContain("user id is 7");
  });

  it("answers commands itself, and ignores a retried update", async () => {
    await POST(update(4, 42, "/id"));
    await POST(update(4, 42, "/id"));
    expect(sent).toHaveLength(1);
    expect(sent[0].body.text).toContain("42");
  });
});
