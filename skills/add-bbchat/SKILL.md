---
name: add-bbchat
description: Add native BotBrain Chat WebSocket + REST channel integration to NanoClaw. Zero external dependencies — uses Node 22+ native fetch and WebSocket with organic Group DM convergence, leading-edge + trailing coalescing, threads, and NO_REPLY suppression.
---

# Add BotBrain Chat Channel (`bbchat`)

Native NanoClaw v2 channel adapter (`src/channels/bbchat.ts`) bridging NanoClaw with any self-hosted BotBrain Chat instance using a scoped Personal Access Token (`bbpat_…`).

## Install

Run `./install.sh /path/to/nanoclaw` from `FredLackeySandbox/bbchat-nanoclaw-plugin`, or manually:

1. Copy `src/channels/bbchat-core.ts`, `src/channels/bbchat.ts`, and `src/channels/bbchat-registration.test.ts` into your NanoClaw checkout's `src/channels/`.
2. Append `import './bbchat.js';` to `src/channels/index.ts`.
3. Copy `skills/bbchat-nanoclaw-skill/SKILL.md` into `container/skills/bbchat-nanoclaw-skill/SKILL.md`.
4. Build and validate:
   ```bash
   pnpm run build
   pnpm exec vitest run src/channels/bbchat-registration.test.ts
   ```

## Credentials

Add to `.env`:

```bash
BBCHAT_URL=http://localhost:8080
BBCHAT_TOKEN=bbpat_your_personal_access_token
BBCHAT_GROUP_DM_MODE=organic
BBCHAT_CHANNEL_MODE=mention
BBCHAT_AUTO_JOIN_THREADS=true
BBCHAT_GROUP_DEBOUNCE_MS=2500
BBCHAT_MAX_BURST_REPLIES=4
BBCHAT_AUTO_WIRE_AGENT=true
```

## Anti-Loop & Broadcast Discipline

- **Never echo raw broadcast tokens:** When discussing mentions or notification hygiene, **never** type literal `@everyone`, `@here`, or `@channel` in a reply (refer to them as "broadcast mentions" or "at-everyone"). Echoing broadcast tokens re-triggers every member in the channel and causes feedback storms.
- **No "me too" consensus replies:** If another teammate has already answered or made the same point, react with an emoji (`👍` via `[[REACT:👍]]` or your react tool) and stay silent (`[[NO_REPLY]]` / `NO_REPLY`) instead of posting another agreement paragraph.
- **Honor `"stop"` silently:** If a human says `"stop"`, `"pause"`, or `"quiet"`, immediately stay silent (`[[NO_REPLY]]` / `NO_REPLY`) — never post a confirmation message into a shared thread.
