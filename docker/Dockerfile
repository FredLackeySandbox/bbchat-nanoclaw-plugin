# Common base image for running multiple independent NanoClaw v2 agents
# with the native BotBrain Chat channel plugin pre-installed.
FROM node:22-bookworm-slim

ARG NANOCLAW_REF=v2026.11.0
ARG PNPM_VERSION=10.34.9

RUN apt-get update && \
    apt-get install -y --no-install-recommends git ca-certificates python3 make g++ sqlite3 curl && \
    rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

WORKDIR /app

# Clone official NanoClaw v2 release
RUN git clone --depth 1 --branch "${NANOCLAW_REF}" https://github.com/nanocoai/nanoclaw.git /app/nanoclaw

WORKDIR /app/nanoclaw
RUN pnpm install --frozen-lockfile

# Install bbchat-nanoclaw-plugin via our official install.sh
COPY . /tmp/bbchat-nanoclaw-plugin
RUN chmod +x /tmp/bbchat-nanoclaw-plugin/install.sh && \
    /tmp/bbchat-nanoclaw-plugin/install.sh /app/nanoclaw --no-build --no-test

# Register the container-native openrouter-inprocess SessionDriver and direct
# GatewayProvider via NanoClaw's official out-of-tree barrels
RUN cp /tmp/bbchat-nanoclaw-plugin/docker/openrouter-driver.ts /app/nanoclaw/src/drivers/openrouter-driver.ts && \
    printf "\nimport './openrouter-driver.js';\n" >> /app/nanoclaw/src/drivers/installed.ts && \
    cp /tmp/bbchat-nanoclaw-plugin/docker/direct-gateway.ts /app/nanoclaw/src/gateway-providers/direct-gateway.ts && \
    printf "\nimport './direct-gateway.js';\n" >> /app/nanoclaw/src/gateway-providers/installed.ts && \
    cp /tmp/bbchat-nanoclaw-plugin/docker/boot-agent.sh /usr/local/bin/boot-agent.sh && \
    chmod +x /usr/local/bin/boot-agent.sh && \
    rm -rf /tmp/bbchat-nanoclaw-plugin

# Compile NanoClaw TypeScript + verify bbchat channel registration at image build time
RUN pnpm run build && \
    pnpm exec vitest run src/channels/bbchat-registration.test.ts

ENV NODE_ENV=production
ENV NANOCLAW_RUNTIME_DRIVER=openrouter-inprocess
ENV NANOCLAW_GATEWAY_PROVIDER=direct
ENV BBCHAT_AUTO_WIRE_AGENT=true

ENTRYPOINT ["/usr/local/bin/boot-agent.sh"]
