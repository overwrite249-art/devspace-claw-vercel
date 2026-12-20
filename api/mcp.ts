// /api/mcp: the same tools, served as a Streamable HTTP MCP server, so Claude,
// ChatGPT, Cursor or any MCP client can drive the agent's sandbox too.
// Stateless: every request is answered on its own. Requires
// Authorization: Bearer <MCP_AUTH_TOKEN>.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { waitUntil } from "@vercel/functions";
import { BRIDGE_TOOLS, bridgeMode, nudgeTyping, runBridgeTool, withInbox } from "../lib/bridge.js";
import { env } from "../lib/env.js";
import { memoryBrief } from "../lib/memory.js";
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
  "You are also the user's agent in Telegram. Their messages arrive appended to your tool answers (📨) or through telegram_read (wait: N to listen for the next one); answer them with telegram_send: short, plain text, result first (reply_to: msg N quotes their message). telegram_react puts a quick 👀 on a message to show you're on it (prefer it to an \"on it\" text); their own reactions and edits arrive too, as [reacted 👍 to msg N] and (edited msg N). If a message got cut off, telegram_read recent: N shows the last N again. Files they send (documents, photos, voice notes, videos) land in /vercel/sandbox/inbox/; send_file sends one back, images inline and videos playable.";

const MEMORY =
  "You have long-term memory in a database: memory_read at the start of a session (your pinned memories are below when there are any), memory_save for anything worth knowing next time, memory_forget to drop one.";

function server(memories = ""): Server {
  const instructions = [SANDBOX, bridgeMode() ? BRIDGE : "", MEMORY, memories].filter(Boolean).join("\n\n");
  const s = new Server({ name: "claw-vercel", version: "1.1.0" }, { capabilities: { tools: {} }, instructions });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...TOOLS, ...BRIDGE_TOOLS].map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema as any })),
  }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const owner = env.allowedUsers[0];
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    // While the agent works, the user sees "typing…" in Telegram.
    if (!req.params.name.startsWith("telegram_")) waitUntil(nudgeTyping().catch(() => {}));
    const bridged = await runBridgeTool(req.params.name, args);
    const r = bridged ?? (await withInbox(
      await runTool(req.params.name, args, {
        box: vercelBox(),
        sendFile: owner ? (name, data, caption, asDocument) => tg.sendFile(owner, name, data, caption, asDocument) : undefined,
      }),
    ));
    return { content: [{ type: "text", text: r.text }], isError: !!r.isError };
  });
  return s;
}

async function isInitialize(req: Request): Promise<boolean> {
  if (req.method !== "POST") return false;
  try {
    const body = await req.clone().json();
    return (Array.isArray(body) ? body : [body]).some((m) => m?.method === "initialize");
  } catch {
    return false;
  }
}

async function handle(req: Request): Promise<Response> {
  if (!authorized(req)) {
    return new Response(JSON.stringify({ error: env.mcpToken ? "bad or missing bearer token" : "set MCP_AUTH_TOKEN to open the MCP endpoint" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" },
    });
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  // Only the initialize answer carries instructions, so only it pays for the memory lookup.
  const memories = (await isInitialize(req)) ? await memoryBrief() : "";
  await server(memories).connect(transport);
  return transport.handleRequest(req);
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
