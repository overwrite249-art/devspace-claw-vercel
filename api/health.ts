import { env } from "../lib/env.js";
import { persistent } from "../lib/kv.js";
import { bridgeMode } from "../lib/bridge.js";
import { memoryBackend } from "../lib/memory.js";

export function GET(): Response {
  return Response.json({
    ok: true,
    mode: bridgeMode() ? "bridge" : "claw",
    telegram: !!env.telegramToken,
    allowedUsers: env.allowedUsers.length,
    model: bridgeMode() ? "your MCP client" : `${env.provider}/${env.model}`,
    tools: env.toolsMcpUrl ? "remote MCP" : "sandbox",
    mcpEndpoint: !!env.mcpToken,
    redis: persistent(),
    memory: memoryBackend(),
  });
}
