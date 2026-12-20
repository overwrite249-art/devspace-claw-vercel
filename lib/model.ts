// Chat models that call tools: the OpenAI chat-completions API (also
// OpenRouter, Groq, Together, DeepSeek, Ollama, vLLM, the Vercel AI Gateway)
// and the Anthropic Messages API.

export interface Call {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type Turn =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; calls?: Call[] }
  | { role: "tool"; callId: string; name: string; text: string; isError?: boolean };

export interface ToolSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

export interface Reply {
  text: string;
  calls: Call[];
}

export interface Model {
  complete(system: string, turns: Turn[], tools: ToolSpec[], signal?: AbortSignal): Promise<Reply>;
}

async function post(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal });
  const text = await res.text();
  if (!res.ok) throw new Error(`model API answered HTTP ${res.status}: ${text.slice(0, 600)}`);
  return JSON.parse(text);
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === "object" ? v : {};
    } catch {
      return { _unparsed: raw };
    }
  }
  return {};
}

export function openAI(baseUrl: string, apiKey: string, model: string): Model {
  const base = (baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
  return {
    async complete(system, turns, tools, signal) {
      const messages: any[] = [{ role: "system", content: system }];
      for (const t of turns) {
        if (t.role === "user") messages.push({ role: "user", content: t.text });
        else if (t.role === "assistant")
          messages.push({
            role: "assistant",
            content: t.text || null,
            ...(t.calls?.length
              ? { tool_calls: t.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) }
              : {}),
          });
        else messages.push({ role: "tool", tool_call_id: t.callId, content: t.text || "(empty)" });
      }
      const body: any = { model, messages };
      if (tools.length) body.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } }));
      const out = await post(`${base}/chat/completions`, apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, body, signal);
      const msg = out.choices?.[0]?.message;
      if (!msg) throw new Error("the model answered with no choices");
      return {
        text: msg.content ?? "",
        calls: (msg.tool_calls ?? []).map((c: any, i: number) => ({ id: c.id || `call_${i}`, name: c.function.name, arguments: parseArgs(c.function.arguments) })),
      };
    },
  };
}

export function anthropic(baseUrl: string, apiKey: string, model: string): Model {
  const base = (baseUrl || "https://api.anthropic.com").replace(/\/$/, "");
  return {
    async complete(system, turns, tools, signal) {
      const messages: any[] = [];
      let results: any[] = [];
      const flush = () => {
        if (results.length) messages.push({ role: "user", content: results });
        results = [];
      };
      for (const t of turns) {
        if (t.role === "user") {
          flush();
          messages.push({ role: "user", content: [{ type: "text", text: t.text || "(empty)" }] });
        } else if (t.role === "assistant") {
          flush();
          const blocks: any[] = [];
          if (t.text?.trim()) blocks.push({ type: "text", text: t.text });
          for (const c of t.calls ?? []) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments });
          messages.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "(no answer)" }] });
        } else {
          results.push({ type: "tool_result", tool_use_id: t.callId, content: t.text || "(empty)", is_error: !!t.isError });
        }
      }
      flush();
      const body: any = { model, max_tokens: 8192, system, messages };
      if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema }));
      const out = await post(`${base}/v1/messages`, { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, body, signal);
      const text: string[] = [];
      const calls: Call[] = [];
      for (const b of out.content ?? []) {
        if (b.type === "text") text.push(b.text);
        if (b.type === "tool_use") calls.push({ id: b.id, name: b.name, arguments: parseArgs(b.input) });
      }
      return { text: text.join("\n"), calls };
    },
  };
}
