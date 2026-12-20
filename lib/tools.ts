// The tools: one set, offered to the built-in agent and served at /api/mcp,
// so a Telegram message and an MCP client drive the same sandbox the same way.
import { forget, format, recall, remember } from "./memory.js";
import { HOME, quote, type Box } from "./sandbox.js";

export interface ToolContext {
  box: Box;
  /** Sends a file to the user (Telegram); undefined where nobody can receive one. */
  sendFile?: (name: string, data: Uint8Array, caption?: string, asDocument?: boolean) => Promise<void>;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

const MAX_OUTPUT = 30_000;

/** Keeps the head and the tail of a long text. */
export function clip(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n… [${text.length - max} characters cut] …\n${text.slice(-half)}`;
}

function str(args: Record<string, unknown>, key: string, required = false): string {
  const v = args[key];
  if (v === undefined || v === null || v === "") {
    if (required) throw new Error(`${key} is required`);
    return "";
  }
  if (typeof v !== "string") throw new Error(`${key} must be a string`);
  return v;
}

function num(args: Record<string, unknown>, key: string, fallback: number): number {
  const v = args[key];
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

const decoder = new TextDecoder();

export const TOOLS: Tool[] = [
  {
    name: "bash",
    description: `Run a shell command in the sandbox (Linux, bash, working folder ${HOME}). Output is the head and tail of stdout+stderr. background: true starts it as a job and returns its id at once (servers, long builds); follow it with job_status.`,
    schema: obj(
      {
        command: { type: "string", description: "The command." },
        cwd: { type: "string", description: `Folder to run in; relative to ${HOME}.` },
        timeout: { type: "number", description: "Seconds before a foreground command is stopped (default 120, at most 600)." },
        background: { type: "boolean", description: "Run as a background job." },
      },
      ["command"],
    ),
    async run(args, { box }) {
      const command = str(args, "command", true);
      const cwd = str(args, "cwd");
      if (args.background === true) {
        const id = await box.start(command, { cwd });
        return { text: `Started ${id}. Follow it with job_status {"id": "${id}"}.` };
      }
      const timeout = Math.min(Math.max(num(args, "timeout", 120), 1), 600);
      const r = await box.run(command, { cwd, timeoutMs: timeout * 1000 });
      const head = r.timedOut ? `[stopped after ${timeout}s; run it with background: true]\n` : `[exit ${r.exitCode}]\n`;
      return { text: head + clip(r.output || "(no output)"), isError: r.timedOut || (r.exitCode ?? 1) !== 0 };
    },
  },
  {
    name: "job_status",
    description: "The state and the last output lines of a background job started with bash {background: true}.",
    schema: obj({ id: { type: "string" }, lines: { type: "number", description: "Last lines to show (default 80)." } }, ["id"]),
    async run(args, { box }) {
      const id = str(args, "id", true);
      if (!/^job_[a-z0-9]+$/.test(id)) throw new Error("not a job id");
      const lines = Math.min(Math.max(num(args, "lines", 80), 1), 2000);
      const r = await box.run(`test -f /tmp/jobs/${id}.log || { echo "no job ${id}"; exit 3; }; if [ -f /tmp/jobs/${id}.exit ]; then echo "[exited ${"$"}(cat /tmp/jobs/${id}.exit)]"; else echo "[running]"; fi; tail -n ${lines} /tmp/jobs/${id}.log`, { timeoutMs: 30_000 });
      return { text: clip(r.output), isError: r.exitCode !== 0 };
    },
  },
  {
    name: "job_kill",
    description: "Stop a background job.",
    schema: obj({ id: { type: "string" } }, ["id"]),
    async run(args, { box }) {
      const id = str(args, "id", true);
      await box.kill(id);
      return { text: `Stopped ${id}.` };
    },
  },
  {
    name: "read",
    description: "Read a text file, with line numbers. offset and limit pick lines (from 1; default the first 2000).",
    schema: obj({ path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, ["path"]),
    async run(args, { box }) {
      const path = str(args, "path", true);
      const data = await box.readFile(path);
      if (!data) return { text: `no file ${path}`, isError: true };
      const all = decoder.decode(data).split("\n");
      const offset = Math.max(1, Math.floor(num(args, "offset", 1)));
      const limit = Math.max(1, Math.floor(num(args, "limit", 2000)));
      const slice = all.slice(offset - 1, offset - 1 + limit);
      const body = slice.map((l, i) => `${String(offset + i).padStart(5)}  ${l}`).join("\n");
      const more = offset - 1 + limit < all.length ? `\n[${all.length - (offset - 1 + limit)} more lines; next offset ${offset + limit}]` : "";
      return { text: clip(body + more, 100_000) };
    },
  },
  {
    name: "write",
    description: "Create or replace a file (folders are made as needed).",
    schema: obj({ path: { type: "string" }, content: { type: "string" } }, ["path", "content"]),
    async run(args, { box }) {
      const path = str(args, "path", true);
      const content = typeof args.content === "string" ? args.content : "";
      await box.writeFile(path, content);
      return { text: `Wrote ${path} (${content.length} characters).` };
    },
  },
  {
    name: "edit",
    description: "Replace exact text in a file. old must match once, unless replaceAll.",
    schema: obj(
      { path: { type: "string" }, old: { type: "string" }, new: { type: "string" }, replaceAll: { type: "boolean" } },
      ["path", "old", "new"],
    ),
    async run(args, { box }) {
      const path = str(args, "path", true);
      const old = str(args, "old", true);
      const replacement = typeof args.new === "string" ? args.new : "";
      const data = await box.readFile(path);
      if (!data) return { text: `no file ${path}`, isError: true };
      const text = decoder.decode(data);
      const count = text.split(old).length - 1;
      if (count === 0) return { text: `old was not found in ${path}; read the file and copy the text exactly`, isError: true };
      if (count > 1 && args.replaceAll !== true) return { text: `old matches ${count} times in ${path}; add context or set replaceAll`, isError: true };
      await box.writeFile(path, text.split(old).join(replacement));
      return { text: `Replaced ${args.replaceAll === true ? count : 1} occurrence(s) in ${path}.` };
    },
  },
  {
    name: "ls",
    description: "List a folder.",
    schema: obj({ path: { type: "string" } }),
    async run(args, { box }) {
      const r = await box.run(`ls -la --group-directories-first ${quote(str(args, "path") || ".")}`, { timeoutMs: 30_000 });
      return { text: clip(r.output), isError: r.exitCode !== 0 };
    },
  },
  {
    name: "grep",
    description: "Search file contents with a regular expression (ripgrep when installed, else grep), skipping .git and node_modules.",
    schema: obj({ pattern: { type: "string" }, path: { type: "string" }, glob: { type: "string", description: "Only files matching, e.g. *.ts" } }, ["pattern"]),
    async run(args, { box }) {
      const pattern = quote(str(args, "pattern", true));
      const path = quote(str(args, "path") || ".");
      const glob = str(args, "glob");
      const rg = `rg -n --max-count 50 ${glob ? "-g " + quote(glob) : ""} -- ${pattern} ${path}`;
      const gr = `grep -rnI --exclude-dir=.git --exclude-dir=node_modules ${glob ? "--include=" + quote(glob) : ""} -e ${pattern} ${path} | head -500`;
      const r = await box.run(`if command -v rg >/dev/null; then ${rg}; else ${gr}; fi`, { timeoutMs: 60_000 });
      if (r.exitCode === 1 && !r.output.trim()) return { text: "No matches." };
      return { text: clip(r.output), isError: (r.exitCode ?? 2) > 1 };
    },
  },
  {
    name: "preview_url",
    description: "The public URL of a port in the sandbox (3000, 5173 or 8080), to open a dev server you started there.",
    schema: obj({ port: { type: "number" } }, ["port"]),
    async run(args, { box }) {
      return { text: await box.url(num(args, "port", 3000)) };
    },
  },
  {
    name: "send_file",
    description:
      "Send a file from the sandbox to the user in Telegram (up to 50 MB), with an optional caption. Images show inline as photos and .mp4/.mov as playable videos; as_document: true sends the raw file instead.",
    schema: obj({ path: { type: "string" }, caption: { type: "string" }, as_document: { type: "boolean" } }, ["path"]),
    async run(args, { box, sendFile }) {
      if (!sendFile) return { text: "No Telegram chat to send to here.", isError: true };
      const path = str(args, "path", true);
      const data = await box.readFile(path);
      if (!data) return { text: `no file ${path}`, isError: true };
      await sendFile(path.split("/").pop() || "file", data, str(args, "caption") || undefined, args.as_document === true);
      return { text: `Sent ${path} (${data.length} bytes).` };
    },
  },
  {
    name: "memory_read",
    description:
      "Read your long-term memories (kept in a database across sessions and MCP clients): facts about the user, preferences, ongoing work, how to run. Call it at the start of a session. Without query: pinned first, then the most recent.",
    schema: obj({
      query: { type: "string", description: "Words that must all appear (case-insensitive)." },
      tag: { type: "string" },
      limit: { type: "number", description: "Default 30, at most 200." },
    }),
    async run(args) {
      return { text: clip(format(await recall({ query: str(args, "query"), tag: str(args, "tag"), limit: num(args, "limit", 30) }))) };
    },
  },
  {
    name: "memory_save",
    description:
      "Save a long-term memory: one short, self-contained note worth knowing next time (a preference, a fact, a decision, a running task). Pinned ones are shown to every new session first. Pass id to update an existing memory instead of adding a duplicate.",
    schema: obj(
      {
        text: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        pinned: { type: "boolean" },
        id: { type: "string", description: "Update this memory instead of adding one." },
      },
      ["text"],
    ),
    async run(args) {
      const tags = Array.isArray(args.tags) ? args.tags.map(String) : undefined;
      const m = await remember({ text: str(args, "text", true), tags, pinned: typeof args.pinned === "boolean" ? args.pinned : undefined, id: str(args, "id") || undefined });
      return { text: `Saved ${m.id}${m.pinned ? " (pinned)" : ""}.` };
    },
  },
  {
    name: "memory_forget",
    description: "Delete a memory by id.",
    schema: obj({ id: { type: "string" } }, ["id"]),
    async run(args) {
      const id = str(args, "id", true);
      return (await forget(id)) ? { text: `Forgot ${id}.` } : { text: `no memory ${id}`, isError: true };
    },
  },
];

export async function runTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { text: `no tool ${name}; the tools are ${TOOLS.map((t) => t.name).join(", ")}`, isError: true };
  try {
    return await tool.run(args ?? {}, ctx);
  } catch (e) {
    return { text: `${name} failed: ${e instanceof Error ? e.message : String(e)}`, isError: true };
  }
}
