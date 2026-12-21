# devspace-claw-vercel

**One serverless agent, reachable from Telegram, with its own computer.** The serverless sibling of [devspace-claw](https://github.com/overwrite249-art/devspace-claw): an [OpenClaw](https://github.com/openclaw/openclaw)-style assistant that runs on Vercel Functions, works in a persistent [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox) (a Linux microVM with bash, git, Node.js and Python), and serves the same tools as an MCP server.

```
 Telegram ──webhook──▶ /api/telegram ──▶ agent loop ──▶ model (OpenAI / Anthropic / any compatible)
                                            │
                                            ▼
                          one tool set: bash, read, write, edit, ls, grep,
                          job_status, job_kill, preview_url, send_file
                                            │
                     ┌──────────────────────┴───────────────────────┐
                     ▼                                              ▼
        Vercel Sandbox "claw" (persistent)       or   TOOLS_MCP_URL: another MCP server
                     ▲                                (e.g. your home mcp-coder)
                     │
 Claude / ChatGPT / Cursor ──▶ /api/mcp (the same tools, bearer token)
```

**Two modes.** With a model key (`AGENT_API_KEY`) the deployment thinks for itself (**claw mode**). Without one it is a **bridge**: your MCP client (Claude, ChatGPT, Cursor...) is the brain. Telegram messages reach it through `/api/mcp` and it answers with `telegram_send`, so no model key is needed at all.

Nothing runs when nobody writes: a message wakes a function, the function wakes the sandbox, and both sleep again.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Foverwrite249-art%2Fdevspace-claw-vercel&env=TELEGRAM_BOT_TOKEN,TELEGRAM_ALLOWED_USERS,TELEGRAM_WEBHOOK_SECRET,MCP_AUTH_TOKEN&envDescription=Bot%20token%20from%20%40BotFather%2C%20your%20Telegram%20user%20id%2C%20and%20two%20long%20random%20strings&envLink=https%3A%2F%2Fgithub.com%2Foverwrite249-art%2Fdevspace-claw-vercel%23deploy&project-name=claw-vercel&repository-name=claw-vercel)

## Quick start (bridge mode, no model key)

1. Deploy with the button above. Set `TELEGRAM_BOT_TOKEN` (from [@BotFather](https://t.me/BotFather)), `TELEGRAM_ALLOWED_USERS` (your user id; message the bot, it tells you), and two long random strings for `TELEGRAM_WEBHOOK_SECRET` and `MCP_AUTH_TOKEN`.
2. Optional: Storage → Marketplace → **MongoDB Atlas** (free) for long-term memory.
3. Open `https://<your-app>.vercel.app/api/setup?key=<TELEGRAM_WEBHOOK_SECRET>` once.
4. Add `https://<your-app>.vercel.app/api/mcp` as an MCP server in Claude, Cursor, ChatGPT or Composio, with the header `Authorization: Bearer <MCP_AUTH_TOKEN>`.
5. Tell your AI: *"Read your memories, then run the Telegram loop."* A fresh memory starts with a pinned note that explains the loop (`telegram_read` with `wait: 50`, answer with `telegram_send`), so that is all it needs. Then message your bot.

## Deploy

1. **Make a bot.** Message [@BotFather](https://t.me/BotFather), send `/newbot`, copy the token.
2. **Import this repository** in Vercel (New Project → Import Git Repository).
3. **Add storage.** Storage → Marketplace → **Upstash for Redis** → connect it to the project. It sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`, where the conversations, the inbox and the per-chat lock live. (Without it everything is kept in memory and lost between runs.)
   Optional, for long-term memory: Storage → Marketplace → **MongoDB Atlas** (the free cluster is enough) → connect it. It sets `MONGODB_URI`; without it memories go to the key-value store above.
4. **Set the environment variables** (see [`.env.example`](.env.example)):

   | Variable | Required | What |
   |---|---|---|
   | `TELEGRAM_BOT_TOKEN` | yes | From @BotFather |
   | `TELEGRAM_WEBHOOK_SECRET` | yes | A long random string; Telegram sends it with every call, and it is the key for `/api/setup` |
   | `TELEGRAM_ALLOWED_USERS` | yes | Your Telegram user id (comma separated for several). Unknown? Leave it empty, message the bot, it tells you |
   | `AGENT_API_KEY` | claw mode | The model's key (or `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`). Leave it out for bridge mode |
   | `AGENT_MODE` | no | `bridge` or `claw`; by default bridge exactly when no model is configured |
   | `AGENT_PROVIDER`, `AGENT_MODEL`, `AGENT_BASE_URL` | no | `openai` (default; any OpenAI-compatible API through `AGENT_BASE_URL`: OpenRouter, Groq, Together, DeepSeek, the Vercel AI Gateway) or `anthropic`; the model (`gpt-4.1` / `claude-sonnet-4-5` by default) |
   | `AGENT_PROMPT` | no | Added to the system prompt: a name, a tone, standing rules |
   | `MCP_AUTH_TOKEN` | bridge mode | Opens `/api/mcp` for MCP clients with `Authorization: Bearer <token>` |
   | `TOOLS_MCP_URL`, `TOOLS_MCP_TOKEN` | no | Use another MCP server's tools instead of the sandbox (see below) |
   | `SANDBOX_NAME`, `SANDBOX_TIMEOUT_MINUTES`, `SANDBOX_VCPUS`, `SANDBOX_GIT_URL` | no | `claw`, `30`, `2`; a repository to clone into a new sandbox |
   | `SHOW_TOOLS` | no | `false` hides the `🔧 bash: ...` lines |
   | `RUN_BUDGET_SECONDS` | no | How long one function run works before it hands over (default 270, under the 300 s limit) |

   The Vercel Sandbox authenticates with the project's OIDC token, which Vercel provides on deployments: no key is needed.
5. **Deploy**, then open `https://<your-app>.vercel.app/api/setup?key=<TELEGRAM_WEBHOOK_SECRET>` once. It points the bot's webhook at the deployment, clears the "/" command menu (the commands still work when typed), and lists anything still missing.
6. Message your bot.

`/api/health` shows what is configured, without secrets.

## How it works

**The webhook answers at once.** `/api/telegram` checks Telegram's secret header, drops retried updates, refuses anyone not in `TELEGRAM_ALLOWED_USERS` (telling them their id, once an hour), answers the commands itself, puts the message in the chat's inbox and returns 200. The work continues after the response with `waitUntil`.

**One run at a time per chat.** A run takes the chat's lock in Redis, takes the inbox, and loops: model call → tool calls → model call, until the model answers without a tool call. Messages sent while it works are picked up after each round of tool calls and added to the conversation, so you can steer it mid-task.

**Long tasks outlive the function limit.** When a run has worked for `RUN_BUDGET_SECONDS`, it saves the conversation (tool calls and all), lets go of the lock and calls `/api/continue`, which starts the next run where this one stopped. A task can go on for as many runs as it needs, up to `AGENT_MAX_STEPS` model calls.

**The sandbox is persistent.** It is one named sandbox (`SANDBOX_NAME`) created with `persistent: true`: its filesystem is restored when it wakes, so clones, installs and the agent's `MEMORY.md` (shown to it at the start of every run) survive. Files you send in Telegram land in `/vercel/sandbox/inbox/`; the agent sends files back with `send_file` and shows a dev server with `preview_url` (ports 3000, 5173, 8080).

**Long-term memory.** `memory_save`, `memory_read` and `memory_forget` keep short notes in MongoDB (`MONGODB_URI`, database `MEMORY_DB`, default `claw`): preferences, facts, running work, how to behave. They outlive the sandbox and are shared by every client: the built-in agent sees the pinned and recent ones in its system prompt, and `/api/mcp` puts them into the `initialize` instructions, so a freshly connected Claude or Cursor already knows them. An empty memory starts with one pinned note on how to run the Telegram loop (`telegram_read` with `wait: 50`, answer with `telegram_send`).

**One MCP.** The tool set is defined once (`lib/tools.ts`). The agent calls it directly; `/api/mcp` serves it to any MCP client, stateless, with a bearer token. Set `TOOLS_MCP_URL` and the agent uses that MCP server instead: point it at your home [devspace-claw](https://github.com/overwrite249-art/devspace-claw) through its Cloudflare tunnel (`https://<tunnel>/mcp`, with its token as `TOOLS_MCP_TOKEN`) and you get a serverless, always-reachable brain working on your own machine.

**Bridge mode.** With no model configured, the bot has no webhook: Telegram itself holds the messages, and `/api/mcp` takes them with `getUpdates` (Telegram keeps them for 24 hours). The agent connected to `/api/mcp` gets them appended to its next tool answer (`📨 New Telegram message(s)...`), or asks with `telegram_read` (`wait: 50` long-polls for the next one), and replies with `telegram_send`. Files land in `/vercel/sandbox/inbox/`; `/id`, `/help` and `/status` are answered by the bridge. No Redis is needed. A webhook left over from claw mode deletes itself on the first message, and `/api/setup` removes it too.

| MCP tool (bridge) | |
|---|---|
| `telegram_read` | The user's new messages, each returned once, with their `msg` id and what they replied to; `wait` seconds to listen (max 50) |
| `telegram_send` | Send a message to the chat that wrote last (or `chat_id`); `reply_to` quotes one of theirs |
| `telegram_react` | An emoji reaction (default 👀) on their last message: "seen, on it" without a message |

While the agent runs other tools, the chat shows *typing…*. Voice notes, audio, videos, round videos and GIFs are saved to the inbox like documents and photos; `send_file` shows images inline and `.mp4` as a playable video (`as_document: true` for the raw file).

| Telegram command | |
|---|---|
| `/new` | Forget the conversation (the sandbox's files stay) |
| `/stop` | Stop after the current step |
| `/status` | Working or idle, turns kept, model, where the tools come from |
| `/id` | Your user id |
| `/help` | What the bot does |

## Several agents

Any number of MCP clients can share the bot. Each one names itself in its MCP URL: `https://<your-app>.vercel.app/api/mcp?agent=<name>` (or an `X-Agent` header; without one it is `claw`). The first agent to connect is the **main** one.

- The main agent gets your Telegram messages, as before, and hands out work to the others (`agent_send`, `to`: a name or `all`); sub-agents report back to it (`to: "main"`) and can't message each other.
- What agents tell each other shows up in Telegram as `💬 claw → fable: …` (`/watch off` hides it).
- Write `fable, …` (or `@fable …`) to talk to one agent directly; it answers with `telegram_send`, signed `[fable]`. Sub-agents never read Telegram themselves, so they can't take the main agent's messages. Their instructions tell them to stay connected, looping on `telegram_read` (which waits 50 s for them by default).
- `agents_list` shows the team. Messages for an agent arrive in its `telegram_read` and on its next tool answer (📨).
- In Telegram: `/agents` lists them (⭐ = main, online = seen in the last 10 minutes), `/main <name>` picks the main agent, `/watch on|off`, `/forget <name>` removes one.

The registry and the inboxes live in MongoDB when `MONGODB_URI` is set, else in Upstash Redis (or memory, for local runs). To share one team with the [Cloudflare edition](https://github.com/overwrite249-art/devspace-claw-cloudflare), set `AGENTS_URL` (its `https://…/agents`) and `AGENTS_TOKEN` (its `MCP_AUTH_TOKEN`): the team then lives in its Durable Object, and this server falls back to its own store when that can't be reached.

## Security

The bot runs commands. Only the user ids in `TELEGRAM_ALLOWED_USERS` are obeyed; webhook calls without the secret header are refused; `/api/mcp` is closed until `MCP_AUTH_TOKEN` is set; secrets are masked in everything sent to Telegram. The sandbox is isolated from the function: the model key and the bot token are not in its environment.

## Develop

```bash
npm install
npm run typecheck
npm test                        # vitest: the agent loop, the tools, the webhook, the MCP endpoint
vercel dev                      # local functions; vercel env pull gives the sandbox its OIDC token
GO_MCP_URL=http://127.0.0.1:7676/mcp GO_MCP_TOKEN=... npm test   # also checks TOOLS_MCP_URL against a live mcp-coder
```

```
api/telegram.ts   the webhook
api/continue.ts   the next run of a long task
api/mcp.ts        the tools as a Streamable HTTP MCP server
api/setup.ts      sets the webhook and the commands
api/health.ts     what is configured
lib/agent.ts      the loop: lock, inbox, budget, hand-over, history
lib/tools.ts      the one tool set
lib/sandbox.ts    the persistent Vercel Sandbox
lib/model.ts      OpenAI-compatible and Anthropic APIs
lib/remote.ts     TOOLS_MCP_URL: another MCP server's tools
lib/kv.ts         Upstash Redis over REST, or memory
lib/memory.ts     long-term memory: MongoDB, or the key-value store
lib/telegram.ts   the Bot API
```

## Cloudflare mirror

A spare MCP server on a Cloudflare Worker (Telegram tools + memory, no sandbox) for when Vercel is down or out of quota: [devspace-claw-cloudflare](https://github.com/overwrite249-art/devspace-claw-cloudflare). The Go edition for your PC is [devspace-claw](https://github.com/overwrite249-art/devspace-claw).
