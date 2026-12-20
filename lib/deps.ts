import { env } from "./env.js";
import type { Deps } from "./agent.js";
import { anthropic, openAI } from "./model.js";
import { vercelBox } from "./sandbox.js";
import * as tg from "./telegram.js";

/** The real world: the model, the sandbox, Telegram, the next run. */
export function liveDeps(origin: string): Deps {
  const model = env.provider === "anthropic" ? anthropic(env.baseUrl, env.apiKey, env.model) : openAI(env.baseUrl, env.apiKey, env.model);
  return {
    model,
    box: vercelBox(),
    send: tg.send,
    typing: tg.typing,
    sendFile: tg.sendDocument,
    remote: env.toolsMcpUrl ? { url: env.toolsMcpUrl, token: env.toolsMcpToken } : undefined,
    async continueLater(chatId) {
      const headers: Record<string, string> = { "Content-Type": "application/json", "x-claw-secret": env.webhookSecret };
      if (env.bypassSecret) headers["x-vercel-protection-bypass"] = env.bypassSecret;
      const res = await fetch(`${origin}/api/continue`, { method: "POST", headers, body: JSON.stringify({ chatId }) });
      if (!res.ok) await tg.send(chatId, `⚠️ I could not hand the work over to the next run (HTTP ${res.status}); say "go on" to continue.`);
    },
  };
}

/** The deployment's public origin, for the hand-over between runs. */
export function originOf(req: Request): string {
  const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (prod) return `https://${prod}`;
  return new URL(req.url).origin;
}
