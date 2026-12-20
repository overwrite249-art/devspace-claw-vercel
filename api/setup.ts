// GET /api/setup?key=<TELEGRAM_WEBHOOK_SECRET>: points the bot's webhook at
// this deployment and sets its command menu. Open it once after deploying.
import { env } from "../lib/env.js";
import { originOf } from "../lib/deps.js";
import { persistent } from "../lib/kv.js";
import { bridgeMode } from "../lib/bridge.js";
import * as tg from "../lib/telegram.js";

export async function GET(req: Request): Promise<Response> {
  const key = new URL(req.url).searchParams.get("key") ?? "";
  if (!env.webhookSecret || key !== env.webhookSecret) {
    return Response.json({ ok: false, error: "open /api/setup?key=<TELEGRAM_WEBHOOK_SECRET>" }, { status: 403 });
  }
  const problems: string[] = [];
  if (!env.telegramToken) problems.push("TELEGRAM_BOT_TOKEN is not set");
  if (!env.allowedUsers.length) problems.push("TELEGRAM_ALLOWED_USERS is empty: the bot will tell you your id when you message it");
  if (bridgeMode() && !env.mcpToken) problems.push("bridge mode needs MCP_AUTH_TOKEN: it is how your agent connects to /api/mcp");
  if (bridgeMode() && !persistent()) problems.push("bridge mode needs Upstash Redis: the webhook and /api/mcp are separate functions and share the inbox through it");
  if (!bridgeMode() && !env.apiKey && !env.baseUrl) problems.push("no model key: set AGENT_API_KEY (or OPENAI_API_KEY / ANTHROPIC_API_KEY)");
  if (!persistent()) problems.push("no Upstash Redis: conversations and locks live in memory and are lost between runs");
  if (!env.telegramToken) return Response.json({ ok: false, problems }, { status: 400 });
  const webhook = `${originOf(req)}/api/telegram`;
  await tg.setWebhook(webhook, env.webhookSecret);
  await tg.setCommands();
  const bot = await tg.me();
  return Response.json({ ok: true, bot: "@" + bot.username, webhook, mode: bridgeMode() ? "bridge" : "claw", problems });
}
