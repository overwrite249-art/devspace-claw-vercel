// TOOLS_MCP_URL: borrow another MCP server's tools instead of the sandbox's,
// e.g. a home mcp-coder published through its Cloudflare tunnel. The agent
// then works on that machine, while it still runs serverless here.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ToolSpec } from "./model.js";
import type { ToolResult } from "./tools.js";

export interface RemoteTools {
  specs: ToolSpec[];
  instructions: string;
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

export async function connectRemote(url: string, token: string): Promise<RemoteTools> {
  const client = new Client({ name: "claw-vercel", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  });
  await client.connect(transport);
  const specs: ToolSpec[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    for (const t of page.tools) specs.push({ name: t.name, description: t.description ?? "", schema: t.inputSchema as Record<string, unknown> });
    cursor = page.nextCursor;
  } while (cursor);
  return {
    specs,
    instructions: client.getInstructions() ?? "",
    async call(name, args) {
      const res: any = await client.callTool({ name, arguments: args });
      const parts: string[] = [];
      for (const c of res.content ?? []) {
        if (c.type === "text") parts.push(c.text);
        else if (c.type === "image") parts.push(`[an image (${c.mimeType}) the text-only agent cannot see]`);
        else parts.push(JSON.stringify(c));
      }
      return { text: parts.join("\n"), isError: !!res.isError };
    },
    async close() {
      await client.close();
    },
  };
}
