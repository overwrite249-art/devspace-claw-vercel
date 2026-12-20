// Settings, all from environment variables (Vercel → Project → Settings →
// Environment Variables). Only TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USERS,
// TELEGRAM_WEBHOOK_SECRET and a model key are required.

function list(v: string | undefined): number[] {
  return (v ?? "")
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isSafeInteger(n) && n !== 0);
}

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === "") return fallback;
  return !["0", "false", "off", "no"].includes(v.trim().toLowerCase());
}

export const env = {
  get telegramToken() {
    return process.env.TELEGRAM_BOT_TOKEN ?? "";
  },
  get allowedUsers() {
    return list(process.env.TELEGRAM_ALLOWED_USERS);
  },
  get webhookSecret() {
    return process.env.TELEGRAM_WEBHOOK_SECRET ?? "";
  },
  get showTools() {
    return bool(process.env.SHOW_TOOLS, true);
  },
  get provider(): "openai" | "anthropic" {
    const p = (process.env.AGENT_PROVIDER ?? "").toLowerCase();
    if (p === "anthropic") return "anthropic";
    if (p === "openai") return "openai";
    return process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY && !process.env.AGENT_API_KEY ? "anthropic" : "openai";
  },
  get apiKey() {
    return process.env.AGENT_API_KEY ?? (this.provider === "anthropic" ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY) ?? "";
  },
  get model() {
    return process.env.AGENT_MODEL || (this.provider === "anthropic" ? "claude-sonnet-4-5" : "gpt-4.1");
  },
  get baseUrl() {
    return process.env.AGENT_BASE_URL ?? "";
  },
  get maxSteps() {
    const n = Number(process.env.AGENT_MAX_STEPS);
    return Number.isInteger(n) && n > 0 ? n : 40;
  },
  get prompt() {
    return process.env.AGENT_PROMPT ?? "";
  },
  /** Seconds one function run may work before it hands over to the next. */
  get budgetSeconds() {
    const n = Number(process.env.RUN_BUDGET_SECONDS);
    return Number.isFinite(n) && n > 30 ? n : 270;
  },
  /** Bearer token for /api/mcp. Without one the MCP endpoint is closed. */
  get mcpToken() {
    return process.env.MCP_AUTH_TOKEN ?? "";
  },
  /** Use another MCP server's tools (e.g. a home mcp-coder) instead of the sandbox. */
  get toolsMcpUrl() {
    return process.env.TOOLS_MCP_URL ?? "";
  },
  get toolsMcpToken() {
    return process.env.TOOLS_MCP_TOKEN ?? "";
  },
  get sandboxName() {
    return process.env.SANDBOX_NAME || "claw";
  },
  get sandboxMinutes() {
    const n = Number(process.env.SANDBOX_TIMEOUT_MINUTES);
    return Number.isFinite(n) && n >= 1 ? n : 30;
  },
  get sandboxVcpus() {
    const n = Number(process.env.SANDBOX_VCPUS);
    return Number.isInteger(n) && n >= 1 ? n : 2;
  },
  get sandboxGitUrl() {
    return process.env.SANDBOX_GIT_URL ?? "";
  },
  get bypassSecret() {
    return process.env.VERCEL_AUTOMATION_BYPASS_SECRET ?? "";
  },
};

/** The secret values this app holds, masked in everything it sends. */
export function secretValues(): string[] {
  return [env.telegramToken, env.apiKey, env.webhookSecret, env.mcpToken, env.toolsMcpToken, env.bypassSecret].filter((s) => s.length >= 8);
}

export function redact(text: string): string {
  let out = text;
  for (const s of secretValues()) out = out.split(s).join("[redacted]");
  return out;
}
