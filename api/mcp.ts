// /api/mcp: the same tools, served as a Streamable HTTP MCP server, so Claude,
// ChatGPT, Cursor or any MCP client can drive the agent's sandbox too.
// Stateless: every request is answered on its own. Requires
// Authorization: Bearer <MCP_AUTH_TOKEN>.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { BRIDGE_TOOLS, bridgeMode, runBridgeTool, withInbox } from "../lib/bridge.js";
import { env } from "../lib/env.js";
import { vercelBox } from "../lib/sandbox.js";
import * as tg from "../lib/telegram.js";
import { runTool, TOOLS } from "../lib/tools.js";

function authorized(req: Request): boolean {
  const token = env.mcpToken;
  if (!token) return false;
  const got = req.headers.get("authorization") ?? "";
  return got === `Bearer ${token}`;
}

const SANDBOX = "A Linux sandbox (Vercel Sandbox) with bash, git, Node.js and Python. Work in /vercel/sandbox; files persist. Long commands: bash {background: true}, then job_status.";
const BRIDGE =
  "You are also the user's agent in Telegram. Their messages arrive appended to your tool answers (📨) or through telegram_read (wait: N to listen for the next one); answer them with telegram_send: short, plain text, result first. Files they send land in /vercel/sandbox/inbox/; send_file sends one back.";

function server(): Server {
  const s = new Server(
    { name: "claw-vercel", version: "1.0.0" },
    { capabilities: { tools: {} }, instructions: bridgeMode() ? `${SANDBOX}\n\n${BRIDGE}` : SANDBOX },
  );
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...TOOLS, ...BRIDGE_TOOLS].map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema as any })),
  }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const owner = env.allowedUsers[0];
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const bridged = await runBridgeTool(req.params.name, args);
    const r = bridged ?? (await withInbox(
      await runTool(req.params.name, args, {
        box: vercelBox(),
        sendFile: owner ? (name, data, caption) => tg.sendDocument(owner, name, data, caption) : undefined,
      }),
    ));
    return { content: [{ type: "text", text: r.text }], isError: !!r.isError };
  });
  return s;
}

async function handle(req: Request): Promise<Response> {
  if (!authorized(req)) {
    return new Response(JSON.stringify({ error: env.mcpToken ? "bad or missing bearer token" : "set MCP_AUTH_TOKEN to open the MCP endpoint" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" },
    });
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server().connect(transport);
  return transport.handleRequest(req);
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
