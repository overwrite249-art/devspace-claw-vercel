import { env } from "../lib/env.js";
import { persistent } from "../lib/kv.js";

export function GET(): Response {
  return Response.json({
    ok: true,
    telegram: !!env.telegramToken,
    allowedUsers: env.allowedUsers.length,
    model: `${env.provider}/${env.model}`,
    tools: env.toolsMcpUrl ? "remote MCP" : "sandbox",
    mcpEndpoint: !!env.mcpToken,
    redis: persistent(),
  });
}
