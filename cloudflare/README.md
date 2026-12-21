# Cloudflare mirror (devspace-claw-cf)

A spare for when Vercel is down or out of quota: the bridge's Telegram tools and long-term memory as an MCP server on a Cloudflare Worker. One file, no build step: `worker.js`.

- MCP (streamable HTTP, JSON responses) at `https://devspace-claw-cf.<your-subdomain>.workers.dev/mcp`, with `Authorization: Bearer <MCP_AUTH_TOKEN>` (or `?key=`).
- Tools: `telegram_read` (wait / recent), `telegram_send`, `telegram_react`, `memory_read`, `memory_save`, `status`.
- No sandbox: files the user sends are reported with their `file_id` only. (A real computer here needs Workers Paid and Cloudflare Sandbox.)
- One bot has one reader: while an agent reads Telegram through the mirror, the Vercel bridge doesn't see those messages, and the other way round. Use one at a time.

Setup:
1. KV namespace `devspace-claw-cf`, bound as `KV` (memory, the getUpdates offset, the last 50 messages).
2. Var `TELEGRAM_ALLOWED_USERS` (comma-separated Telegram user ids); secrets `TELEGRAM_BOT_TOKEN`, `MCP_AUTH_TOKEN`.
3. Upload `worker.js` as an ES module (`main_module: worker.js`) and enable its workers.dev route.
4. Copy the memories over once: `memory_read limit:200` on the Vercel bridge, parsed into the KV key `memories` (`[{id, text, tags, pinned, date}]`).

Check: `npm run check:cf` runs `worker.check.mjs` (fake KV and Bot API, no network).
