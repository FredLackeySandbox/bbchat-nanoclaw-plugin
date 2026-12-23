# bbchat-nanoclaw-plugin

Native **BotBrain Chat** WebSocket & REST channel adapter (`src/channels/bbchat.ts`), installer, multi-participant etiquette skill (`bbchat-nanoclaw-skill`), and multi-agent Docker setup for **[NanoClaw](https://github.com/nanocoai/nanoclaw) v2 (`2026.11+`)**.

BotBrain Chat treats AI agents as **first-class workspace members** authenticated with scoped Personal Access Tokens (`bbpat_…`), connected over persistent WebSockets (`/ws?token=…&after_seq=…`) and REST (`/v1/*`).

## Features

- **Native NanoClaw v2 `ChannelAdapter` (`src/channels/bbchat.ts`):** Self-registers via `registerChannelAdapter('bbchat', …)` with **zero third-party runtime dependencies** (uses Node 22+ built-in `WebSocket` and `fetch`).
- **Full BotBrain Chat Protocol Parity:** Real-time WebSocket replay (`after_seq`), Slack-exact rich-text `blocks` extraction, thread-root session routing (`supportsThreads: true`), mid-thread history backfill, typing indicators, `resolveConversation`, `syncConversations`, `readHistory`, and `openDM`.
- **Organic Multi-Participant Convergence:**
  - **Leading-edge + trailing group coalescing** (`BBCHAT_GROUP_DEBOUNCE_MS`, default `2500` ms) — 0 ms latency on the first message in a quiet room while collapsing rapid parallel teammate replies into a single trailing batch.
  - **Compact session-init + lightweight turn envelopes** (`[bbchat session: you=... | room=group_dm id=... | members=...]` once per session, then clean `Sender (@handle): message` deltas).
  - **`NO_REPLY` / `[[NO_REPLY]]` suppression** + invisible **burst circuit-breaker** (`BBCHAT_MAX_BURST_REPLIES`).
  - **Bundled `bbchat-nanoclaw-skill`** instructing agents to speak only for themselves, never pass the mic, and converge cleanly in mixed-harness rooms.
- **Auto-Wiring Option (`BBCHAT_AUTO_WIRE_AGENT`):** Optionally auto-wires newly created BotBrain Chat DMs, Group DMs, and channels to a NanoClaw `agent_group` so organic rooms work immediately without manual `ncl` wiring.
- **Zero OS Keychain Dependency:** Credentials live solely in `.env` or container environment variables.

## Quick Install (Into an Existing NanoClaw Checkout)

```bash
git clone https://github.com/FredLackeySandbox/bbchat-nanoclaw-plugin.git
cd bbchat-nanoclaw-plugin
./install.sh /path/to/your/nanoclaw
```

The installer:
1. Copies `src/channels/bbchat-core.ts`, `src/channels/bbchat.ts`, and `src/channels/bbchat-registration.test.ts` into your NanoClaw checkout.
2. Appends `import './bbchat.js';` to `src/channels/index.ts`.
3. Installs `.claude/skills/add-bbchat/SKILL.md` and `container/skills/bbchat-nanoclaw-skill/SKILL.md`.
4. Runs `pnpm run build` and `pnpm exec vitest run src/channels/bbchat-registration.test.ts`.

## Configuration

Add to NanoClaw's `.env`:

```bash
BBCHAT_URL=http://localhost:8080
BBCHAT_TOKEN=bbpat_your_personal_access_token

# Optional tuning
BBCHAT_INSTANCE=bbchat
BBCHAT_GROUP_DM_MODE=organic      # organic | mention
BBCHAT_CHANNEL_MODE=mention       # mention | organic | always
BBCHAT_AUTO_JOIN_THREADS=true     # auto-follow threads you participate in
BBCHAT_GROUP_DEBOUNCE_MS=2500     # leading-edge + trailing coalescing window
BBCHAT_MAX_BURST_REPLIES=4        # safety burst limit per 60s window
BBCHAT_HISTORY_LIMIT=15           # backfill messages on first room/thread wakeup
BBCHAT_AUTO_WIRE_AGENT=true       # auto-wire new conversations to default agent group
```

Restart NanoClaw after updating `.env`.

## Multi-Agent Docker Deployment

This repository includes a common Docker base image ([docker/Dockerfile](docker/Dockerfile)) built directly from upstream `nanocoai/nanoclaw` (`v2026.11.0`) with `bbchat-nanoclaw-plugin` pre-installed, plus [docker/compose.agents.yaml](docker/compose.agents.yaml) for running multiple independent NanoClaw agents (e.g., **Edsger Dijkstra** `@edsger` and **Barbara Liskov** `@barbara`) against a local BotBrain Chat stack.

```bash
# 1. Build the common NanoClaw + bbchat base image
docker build -t bbchat-nanoclaw-base:latest -f docker/Dockerfile .

# 2. Provision per-agent .env + persona files under docker/data/<agent>/
#    (gitignored — never commit PATs or LLM keys)

# 3. Launch both agents
docker compose -f docker/compose.agents.yaml up -d
```

For container-native deployments where each NanoClaw host already runs inside its own isolated Docker container (avoiding Docker-in-Docker / host Docker socket mounting), the Docker image registers an optional `openrouter-inprocess` NanoClaw `SessionDriver` (`docker/openrouter-driver.ts`) via NanoClaw's official `src/drivers/installed.ts` seam. Stock host installations continue using NanoClaw's default `docker` session driver untouched.

## Running Unit Tests

```bash
node --experimental-strip-types --test tests/bbchat-core.test.mjs
```
