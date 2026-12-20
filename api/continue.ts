// POST /api/continue: the next run of a long task, started by the run before
// it when its time was up.
import { waitUntil } from "@vercel/functions";
import { processChat } from "../lib/agent.js";
import { liveDeps, originOf } from "../lib/deps.js";
import { env } from "../lib/env.js";

export async function POST(req: Request): Promise<Response> {
  if (!env.webhookSecret || req.headers.get("x-claw-secret") !== env.webhookSecret) return new Response("forbidden", { status: 403 });
  const { chatId } = (await req.json()) as { chatId: number };
  if (!Number.isSafeInteger(chatId)) return new Response("bad chat", { status: 400 });
  waitUntil(processChat(chatId, liveDeps(originOf(req))).catch(() => {}));
  return new Response("ok");
}
