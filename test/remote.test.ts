import { describe, expect, it } from "vitest";
import { connectRemote } from "../lib/remote.js";

// Runs against a live MCP server only when one is named, e.g. a local
// mcp-coder: GO_MCP_URL=http://127.0.0.1:7676/mcp GO_MCP_TOKEN=... npm test
const url = process.env.GO_MCP_URL;

describe.skipIf(!url)("TOOLS_MCP_URL against a live server", () => {
  it("lists and calls its tools", async () => {
    const remote = await connectRemote(url!, process.env.GO_MCP_TOKEN ?? "");
    try {
      expect(remote.specs.map((s) => s.name)).toContain("list_roots");
      const r = await remote.call("list_roots", {});
      expect(r.isError).toBe(false);
      expect(r.text.length).toBeGreaterThan(0);
    } finally {
      await remote.close();
    }
  });
});
