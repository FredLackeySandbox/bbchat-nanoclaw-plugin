/**
 * Native BotBrain Chat channel adapter for NanoClaw v2.
 *
 * Self-registers on import via `registerChannelAdapter()`.
 * Zero third-party runtime dependencies — uses Node 22+ native `fetch` and `WebSocket`.
 *
 * Required env vars (.env or process env):
 *   BBCHAT_URL    — Base URL of the BotBrain Chat server (e.g. http://localhost:8080)
 *   BBCHAT_TOKEN  — Scoped Personal Access Token (bbpat_...)
 *
 * Optional env vars:
 *   BBCHAT_INSTANCE           — Adapter instance key (default: "bbchat")
 *   BBCHAT_GROUP_DM_MODE      — "organic" (default) | "mention"
 *   BBCHAT_CHANNEL_MODE       — "mention" (default) | "organic" | "always"
 *   BBCHAT_AUTO_JOIN_THREADS  — "true" (default) | "false"
 *   BBCHAT_GROUP_DEBOUNCE_MS  — Leading-edge + trailing group coalescing window (default: 2500)
 *   BBCHAT_MAX_BURST_REPLIES  — Safety circuit-breaker replies per 60s window (default: 4)
 *   BBCHAT_HISTORY_LIMIT      — Backfill messages on first thread/room wakeup (default: 15)
 *   BBCHAT_AUTO_WIRE_AGENT    — Agent group folder name, or "true" to auto-wire first agent group
 *                               to new BotBrain Chat DMs/Group DMs/channels on arrival.
 */
import { randomUUID } from 'node:crypto';

import { getAgentGroupByFolder, getAllAgentGroups } from '../db/agent-groups.js';
import {
  createMessagingGroupAgent,
  createMessagingGroupIfAbsent,
  getMessagingGroupWithAgentCount,
} from '../db/messaging-groups.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import type {
  ChannelAdapter,
  ChannelDefaults,
  ChannelSetup,
  ConversationInfo,
  HistoryLine,
  OutboundMessage,
  ResolvedConversation,
} from './adapter.js';
import {
  BBCHAT_CLIENT_ID,
  BurstGuard,
  GroupCoalescer,
  buildWsHelloFrame,
  cleanReplyText,
  computeStaggerDelayMs,
  extractMentionedHandles,
  extractMessageText,
  extractReactionDirective,
  formatMembersSummary,
  formatRoomContext,
  isDirectMention,
  isInternalNotice,
  isMentioned,
  isNoReply,
  loadInstallationId,
  markdownToRichText,
  normalizeInstallationId,
  normalizeIsoTimestamp,
  resolveNanoClawStateDir,
  saveInstallationId,
  type BbChatActiveTyper,
  type BbChatChannel,
  type BbChatMessage,
  type BbChatUser,
} from './bbchat-core.js';
import { registerChannelAdapter } from './channel-registry.js';

const ENV_KEYS = [
  'BBCHAT_URL',
  'BBCHAT_TOKEN',
  'BBCHAT_INSTANCE',
  'BBCHAT_GROUP_DM_MODE',
  'BBCHAT_CHANNEL_MODE',
  'BBCHAT_AUTO_JOIN_THREADS',
  'BBCHAT_GROUP_DEBOUNCE_MS',
  'BBCHAT_STAGGER_MIN_MS',
  'BBCHAT_STAGGER_MAX_MS',
  'BBCHAT_TYPING_HOLD_MAX_MS',
  'BBCHAT_MAX_BURST_REPLIES',
  'BBCHAT_HISTORY_LIMIT',
  'BBCHAT_AUTO_WIRE_AGENT',
  'BBCHAT_INSTALLATION_ID',
  'BBCHAT_STATE_DIR',
] as const;

export const BBCHAT_DEFAULTS: ChannelDefaults = {
  dm: {
    engageMode: 'pattern',
    engagePattern: '.',
    threads: true,
    unknownSenderPolicy: 'public',
  },
  group: {
    engageMode: 'pattern',
    engagePattern: '.',
    threads: true,
    unknownSenderPolicy: 'public',
  },
  mentions: 'platform',
};

interface BbChatConfig {
  baseUrl: string;
  token: string;
  instance: string;
  groupDmMode: 'organic' | 'mention';
  channelMode: 'mention' | 'organic' | 'always';
  autoJoinThreads: boolean;
  groupDebounceMs: number;
  staggerMinMs: number;
  staggerMaxMs: number;
  typingHoldMaxMs: number;
  maxBurstReplies: number;
  historyLimit: number;
  autoWireAgent: string;
  installationId: string | null;
  stateDir: string;
}

interface PendingGroupMessage {
  msg: BbChatMessage;
  channel: BbChatChannel;
  senderLabel: string;
  senderId: string;
  body: string;
  mentionedHandles: string[];
  isMention: boolean;
  isDirectMention: boolean;
  threadRootId: string | null;
  createdAt: string;
}

function readConfig(): BbChatConfig | null {
  const fileEnv = readEnvFile([...ENV_KEYS]);
  const get = (k: (typeof ENV_KEYS)[number]): string =>
    (process.env[k] ?? fileEnv[k] ?? '').trim();

  const baseUrl = get('BBCHAT_URL').replace(/\/+$/, '');
  const token = get('BBCHAT_TOKEN');
  if (!baseUrl || !token) return null;

  const rawGroupDm = get('BBCHAT_GROUP_DM_MODE').toLowerCase();
  const rawChannel = get('BBCHAT_CHANNEL_MODE').toLowerCase();
  const parseNonNeg = (raw: string, fallback: number): number => {
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };

  return {
    baseUrl,
    token,
    instance: get('BBCHAT_INSTANCE') || 'bbchat',
    groupDmMode: rawGroupDm === 'mention' ? 'mention' : 'organic',
    channelMode:
      rawChannel === 'organic' || rawChannel === 'always' ? rawChannel : 'mention',
    autoJoinThreads: get('BBCHAT_AUTO_JOIN_THREADS').toLowerCase() !== 'false',
    groupDebounceMs: parseNonNeg(get('BBCHAT_GROUP_DEBOUNCE_MS'), 2500),
    staggerMinMs: parseNonNeg(get('BBCHAT_STAGGER_MIN_MS'), 2000),
    staggerMaxMs: parseNonNeg(get('BBCHAT_STAGGER_MAX_MS'), 10_000),
    typingHoldMaxMs: parseNonNeg(get('BBCHAT_TYPING_HOLD_MAX_MS'), 20_000),
    maxBurstReplies: parseNonNeg(get('BBCHAT_MAX_BURST_REPLIES'), 4),
    historyLimit: Math.max(1, Number.parseInt(get('BBCHAT_HISTORY_LIMIT') || '15', 10) || 15),
    autoWireAgent: get('BBCHAT_AUTO_WIRE_AGENT'),
    installationId: normalizeInstallationId(get('BBCHAT_INSTALLATION_ID')),
    stateDir: resolveNanoClawStateDir(get('BBCHAT_STATE_DIR')),
  };
}

function stripPlatformPrefix(platformId: string): string {
  return platformId.startsWith('bbchat:') ? platformId.slice('bbchat:'.length) : platformId;
}

function toPlatformId(channelId: string): string {
  return channelId.startsWith('bbchat:') ? channelId : `bbchat:${channelId}`;
}

export function createBbChatAdapter(cfg: BbChatConfig): ChannelAdapter {
  let setupCfg: ChannelSetup | null = null;
  let ws: WebSocket | null = null;
  let connected = false;
  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let lastSeq = 0;
  let installationId: string | null = loadInstallationId(cfg.stateDir, cfg.installationId);

  let selfUser: BbChatUser | null = null;
  const usersById = new Map<string, BbChatUser>();
  const usersByHandle = new Map<string, BbChatUser>();
  const channelsById = new Map<string, BbChatChannel>();
  const participatedThreads = new Set<string>();
  const seenBackfillKeys = new Set<string>();
  const initializedSessions = new Map<string, string>();
  const seenMessageIds = new Set<string>();
  const wiredPlatformIds = new Set<string>();
  const lastSpokeAt = new Map<string, number>();
  const peerTyping = new Map<string, Map<string, number>>();
  const lastInboundMsgIdByRoom = new Map<string, string>();

  function parseRoomKey(roomKey: string): { channelId: string; threadRootId: string | null } {
    const idx = roomKey.indexOf(':thread:');
    if (idx === -1) return { channelId: roomKey, threadRootId: null };
    return { channelId: roomKey.slice(0, idx), threadRootId: roomKey.slice(idx + 8) || null };
  }

  function makeRoomKey(channelId: string, threadRootId: string | null): string {
    return threadRootId ? `${channelId}:thread:${threadRootId}` : channelId;
  }

  async function getActiveTypers(
    channelId: string,
    threadRootId: string | null = null,
  ): Promise<BbChatActiveTyper[]> {
    const qs = threadRootId ? `?thread_root_id=${encodeURIComponent(threadRootId)}` : '';
    const raw = await api<{ typers?: BbChatActiveTyper[] }>(
      'GET',
      `/v1/channels/${encodeURIComponent(channelId)}/typing${qs}`,
    );
    return Array.isArray(raw?.typers) ? raw.typers : [];
  }

  async function sendTypingIndicator(
    channelId: string,
    threadRootId: string | null = null,
  ): Promise<void> {
    try {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'typing',
            channel_id: channelId,
            thread_root_id: threadRootId ?? null,
          }),
        );
        return;
      }
    } catch {
      /* fallback to REST */
    }
    await api('POST', `/v1/channels/${encodeURIComponent(channelId)}/typing`, {
      thread_root_id: threadRootId ?? null,
    }).catch(() => {});
  }

  async function isPeerTyping(roomKey: string): Promise<boolean> {
    const m = peerTyping.get(roomKey);
    if (m) {
      const now = Date.now();
      for (const [uid, exp] of m.entries()) {
        if (exp <= now) m.delete(uid);
      }
      if (m.size > 0) return true;
      peerTyping.delete(roomKey);
    }
    try {
      const { channelId, threadRootId } = parseRoomKey(roomKey);
      const typers = await getActiveTypers(channelId, threadRootId);
      return typers.some((t) => String(t.user_id) !== selfUser?.id);
    } catch {
      return false;
    }
  }

  const burstGuard = new BurstGuard(cfg.maxBurstReplies, 60_000);
  const coalescer = new GroupCoalescer<PendingGroupMessage>(
    cfg.groupDebounceMs,
    async (roomKey, items) => {
      await flushGroupBatch(roomKey, items);
    },
    {
      typingHoldMaxMs: cfg.typingHoldMaxMs,
      isPeerTyping,
    },
  );

  function captureInstallationId(raw: string | null | undefined): void {
    if (installationId) return;
    const norm = saveInstallationId(cfg.stateDir, raw);
    if (norm) installationId = norm;
  }

  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${cfg.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${cfg.token}`,
      'X-BBChat-Client': BBCHAT_CLIENT_ID,
      'User-Agent': BBCHAT_CLIENT_ID,
      ...(installationId ? { 'X-BBChat-Installation-Id': installationId } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    const res = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    captureInstallationId(res.headers.get('x-bbchat-installation-id'));
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`BotBrain Chat ${method} ${path} failed (${res.status}): ${detail.slice(0, 300)}`);
    }
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  function rememberUser(u: Partial<BbChatUser> & { id?: string; user_id?: string; username?: string }): void {
    const id = u.id ?? u.user_id;
    if (!id) return;
    const handle = u.handle ?? u.username ?? id;
    const displayName = u.display_name ?? handle;
    const rec: BbChatUser = { id, handle, display_name: displayName, email: u.email };
    usersById.set(id, rec);
    usersByHandle.set(handle.toLowerCase(), rec);
  }

  function formatUser(userId: string): string {
    const u = usersById.get(userId);
    if (!u) return userId;
    return `${u.display_name} (@${u.handle})`;
  }

  async function refreshUsers(): Promise<void> {
    try {
      const raw = await api<BbChatUser[] | { users?: BbChatUser[]; items?: BbChatUser[] }>(
        'GET',
        '/v1/users?limit=200',
      );
      const list = Array.isArray(raw) ? raw : raw?.users ?? raw?.items ?? [];
      for (const u of list) rememberUser(u);
    } catch (err) {
      log.warn('bbchat: failed to refresh user directory', { err: String(err) });
    }
  }

  async function refreshChannels(): Promise<void> {
    const raw = await api<BbChatChannel[] | { channels?: BbChatChannel[]; items?: BbChatChannel[] }>(
      'GET',
      '/v1/channels?limit=200',
    );
    const list = Array.isArray(raw) ? raw : raw?.channels ?? raw?.items ?? [];
    for (const ch of list) {
      channelsById.set(ch.id, ch);
      if (Array.isArray(ch.members)) {
        for (const m of ch.members) rememberUser(m);
      }
    }
  }

  async function getOrFetchChannel(channelId: string): Promise<BbChatChannel> {
    let ch = channelsById.get(channelId);
    if (!ch) {
      await refreshChannels().catch(() => {});
      ch = channelsById.get(channelId);
    }
    if (!ch) {
      try {
        ch = await api<BbChatChannel>('GET', `/v1/channels/${encodeURIComponent(channelId)}`);
        if (ch?.id) channelsById.set(ch.id, ch);
      } catch {
        ch = { id: channelId, kind: 'public', name: channelId };
      }
    }
    return ch;
  }

  function channelParticipantIds(ch: BbChatChannel): string[] {
    if (Array.isArray(ch.member_ids) && ch.member_ids.length > 0) return ch.member_ids;
    if (Array.isArray(ch.members) && ch.members.length > 0) {
      return ch.members.map((m) => m.id ?? m.user_id ?? '').filter(Boolean);
    }
    return [];
  }

  function channelDisplayName(ch: BbChatChannel): string {
    if (ch.name && ch.name.trim()) return ch.name.trim();
    const ids = channelParticipantIds(ch).filter((id) => id !== selfUser?.id);
    if (ids.length > 0) {
      return ids.map((id) => usersById.get(id)?.display_name ?? id).join(', ');
    }
    return ch.id;
  }

  function participantLabels(ch: BbChatChannel): string[] {
    return channelParticipantIds(ch).map((id) => formatUser(id));
  }

  async function ensureAutoWired(platformId: string, name: string, isGroup: boolean): Promise<void> {
    if (!cfg.autoWireAgent || cfg.autoWireAgent.toLowerCase() === 'false') return;
    if (wiredPlatformIds.has(platformId)) return;

    try {
      const existing = await getMessagingGroupWithAgentCount('bbchat', platformId, cfg.instance);
      let mgId: string;
      let agentCount: number;

      if (!existing) {
        mgId = `mg-bbchat-${randomUUID().slice(0, 8)}`;
        await createMessagingGroupIfAbsent({
          id: mgId,
          channel_type: 'bbchat',
          platform_id: platformId,
          instance: cfg.instance,
          name,
          is_group: isGroup ? 1 : 0,
          unknown_sender_policy: 'public',
          denied_at: null,
          created_at: new Date().toISOString(),
        });
        const reloaded = await getMessagingGroupWithAgentCount('bbchat', platformId, cfg.instance);
        if (!reloaded) return;
        mgId = reloaded.mg.id;
        agentCount = reloaded.agentCount;
      } else {
        mgId = existing.mg.id;
        agentCount = existing.agentCount;
      }

      if (agentCount === 0) {
        const targetAgent =
          cfg.autoWireAgent.toLowerCase() === 'true'
            ? (await getAllAgentGroups())[0]
            : (await getAgentGroupByFolder(cfg.autoWireAgent)) ?? (await getAllAgentGroups())[0];
        if (!targetAgent) {
          log.warn('bbchat: auto-wire enabled but no agent_groups exist in NanoClaw DB');
          return;
        }
        await createMessagingGroupAgent({
          id: `mga-bbchat-${randomUUID().slice(0, 8)}`,
          messaging_group_id: mgId,
          agent_group_id: targetAgent.id,
          engage_mode: 'pattern',
          engage_pattern: '.',
          sender_scope: 'all',
          ignored_message_policy: 'accumulate',
          session_mode: 'shared',
          priority: 100,
          threads: 1,
          created_at: new Date().toISOString(),
        });
        log.info('bbchat: auto-wired conversation to agent group', {
          platformId,
          agentGroup: targetAgent.name,
          isGroup,
        });
      }
      wiredPlatformIds.add(platformId);
    } catch (err) {
      log.error('bbchat: auto-wire failed', { platformId, err: String(err) });
    }
  }

  async function fetchBackfillLines(
    channelId: string,
    threadRootId: string | null,
    excludeIds: Set<string>,
  ): Promise<string[]> {
    const key = `${channelId}:${threadRootId ?? 'main'}`;
    if (seenBackfillKeys.has(key)) return [];
    seenBackfillKeys.add(key);

    try {
      let list: BbChatMessage[] = [];
      if (threadRootId) {
        const data = await api<{ message?: BbChatMessage; replies?: BbChatMessage[] }>(
          'GET',
          `/v1/messages/${encodeURIComponent(threadRootId)}?include_thread=true`,
        );
        if (data?.message) list.push(data.message);
        if (Array.isArray(data?.replies)) list.push(...data.replies);
      } else {
        const raw = await api<BbChatMessage[] | { messages?: BbChatMessage[]; items?: BbChatMessage[] }>(
          'GET',
          `/v1/channels/${encodeURIComponent(channelId)}/messages?limit=${cfg.historyLimit}`,
        );
        list = Array.isArray(raw) ? raw : raw?.messages ?? raw?.items ?? [];
      }
      const filtered = list.filter((m) => m?.id && !excludeIds.has(m.id));
      if (filtered.length === 0) return [];
      const sorted = [...filtered].sort((a, b) =>
        String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
      );
      return sorted
        .slice(-cfg.historyLimit)
        .map((m) => `- ${formatUser(m.author_id ?? m.sender_id ?? '')}: ${extractMessageText(m)}`)
        .filter((line) => line.trim().length > 2);
    } catch {
      return [];
    }
  }

  async function fetchLiveRoomSnapshot(
    channelId: string,
    threadRootId: string | null,
    excludeIds: Set<string>,
    oldestCreatedAt: string,
  ): Promise<{ roomUpdateLines: string[]; activeTypers: string[] }> {
    let roomUpdateLines: string[] = [];
    let activeTypers: string[] = [];
    try {
      const [msgs, typers] = await Promise.all([
        threadRootId
          ? api<{ message?: BbChatMessage; replies?: BbChatMessage[] }>(
              'GET',
              `/v1/messages/${encodeURIComponent(threadRootId)}?include_thread=true`,
            ).then((d) => [
              ...(d?.message ? [d.message] : []),
              ...(Array.isArray(d?.replies) ? d.replies : []),
            ])
          : api<BbChatMessage[] | { messages?: BbChatMessage[]; items?: BbChatMessage[] }>(
              'GET',
              `/v1/channels/${encodeURIComponent(channelId)}/messages?limit=15`,
            ).then((raw) => (Array.isArray(raw) ? raw : raw?.messages ?? raw?.items ?? [])),
        getActiveTypers(channelId, threadRootId).catch(() => []),
      ]);

      const recent = msgs
        .filter((m) => m?.id && !excludeIds.has(String(m.id)))
        .filter(
          (m) => !oldestCreatedAt || !m.created_at || String(m.created_at) >= oldestCreatedAt,
        )
        .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')));

      roomUpdateLines = recent
        .slice(-8)
        .map((m) => {
          const txt = extractMessageText(m).trim();
          if (!txt || isInternalNotice(txt)) return '';
          return `- ${formatUser(m.author_id ?? m.sender_id ?? '')}: ${txt}`;
        })
        .filter(Boolean);

      activeTypers = typers
        .filter((t) => String(t.user_id) !== selfUser?.id)
        .map((t) => `${t.display_name || t.handle} (@${t.handle})`);
    } catch {
      /* ignore snapshot failure */
    }
    return { roomUpdateLines, activeTypers };
  }

  async function dispatchToNanoClaw(
    channel: BbChatChannel,
    threadRootId: string | null,
    msgId: string,
    senderLabel: string,
    senderId: string,
    body: string,
    mentionedHandles: string[],
    isMention: boolean,
    timestamp: string,
    isGroup: boolean,
    excludeBackfillIds: Set<string>,
    isBatch = false,
    oldestCreatedAt = '',
  ): Promise<void> {
    if (!setupCfg || !selfUser) return;
    const platformId = toPlatformId(channel.id);
    const chName = channelDisplayName(channel);
    const roomKey = makeRoomKey(channel.id, threadRootId);
    lastInboundMsgIdByRoom.set(roomKey, msgId);

    setupCfg.onMetadata(platformId, chName, isGroup);
    await ensureAutoWired(platformId, chName, isGroup);

    const historyLines = isGroup
      ? await fetchBackfillLines(channel.id, threadRootId, excludeBackfillIds)
      : [];

    const { roomUpdateLines, activeTypers } = isGroup
      ? await fetchLiveRoomSnapshot(channel.id, threadRootId, excludeBackfillIds, oldestCreatedAt)
      : { roomUpdateLines: [], activeTypers: [] };

    const participants = participantLabels(channel);
    const sessionKey = roomKey;
    const membersSig = formatMembersSummary(participants);
    const prevSig = initializedSessions.get(sessionKey);
    const isSessionInit = prevSig === undefined;
    const membersUpdated = !isSessionInit && prevSig !== membersSig;
    if (isGroup) initializedSessions.set(sessionKey, membersSig);

    const text = isGroup
      ? formatRoomContext({
          selfName: selfUser.display_name,
          selfHandle: selfUser.handle,
          channelId: channel.id,
          channelKind: roomKindLabel(channel.kind),
          channelName: channel.name ? channel.name.trim() : '',
          participants,
          senderLabel,
          mentionedHandles,
          threadRootId,
          body,
          historyLines,
          roomUpdateLines,
          activeTypers,
          isBatch,
          isSessionInit,
          membersUpdated,
        })
      : body;

    void sendTypingIndicator(channel.id, threadRootId);

    await setupCfg.onInbound(platformId, threadRootId, {
      id: msgId,
      kind: 'chat',
      content: {
        text,
        sender: senderLabel,
        senderId: `bbchat:${senderId}`,
        channelId: channel.id,
        channelKind: channel.kind,
        threadId: threadRootId,
      },
      timestamp: normalizeIsoTimestamp(timestamp),
      isGroup,
      isMention,
    });
  }

  async function flushGroupBatch(_roomKey: string, items: PendingGroupMessage[]): Promise<void> {
    if (items.length === 0) return;
    const last = items[items.length - 1]!;
    const excludeIds = new Set(items.map((i) => i.msg.id));
    const oldestCreatedAt = items.map((i) => i.createdAt).filter(Boolean).sort()[0] ?? '';

    if (items.length === 1) {
      await dispatchToNanoClaw(
        last.channel,
        last.threadRootId,
        last.msg.id,
        last.senderLabel,
        last.senderId,
        last.body,
        last.mentionedHandles,
        last.isMention,
        normalizeIsoTimestamp(last.msg.created_at),
        true,
        excludeIds,
        false,
        oldestCreatedAt,
      );
      return;
    }

    const combinedBody = items.map((i) => `- ${i.senderLabel}: ${i.body}`).join('\n');
    const allMentions = [...new Set(items.flatMap((i) => i.mentionedHandles))];
    const anyMention = items.some((i) => i.isMention);
    await dispatchToNanoClaw(
      last.channel,
      last.threadRootId,
      last.msg.id,
      last.senderLabel,
      last.senderId,
      combinedBody,
      allMentions,
      anyMention,
      normalizeIsoTimestamp(last.msg.created_at),
      true,
      excludeIds,
      true,
      oldestCreatedAt,
    );
  }

  function isDirectKind(kind: string): boolean {
    return kind === 'direct' || kind === 'dm';
  }

  function isGroupDmKind(kind: string): boolean {
    return kind === 'group_direct' || kind === 'group_dm';
  }

  function roomKindLabel(kind: string): string {
    if (isDirectKind(kind)) return 'dm';
    if (isGroupDmKind(kind)) return 'group_dm';
    return kind;
  }

  function shouldWake(channel: BbChatChannel, threadRootId: string | null, mentioned: boolean): boolean {
    if (isDirectKind(channel.kind)) return true;
    if (mentioned) return true;
    if (threadRootId && cfg.autoJoinThreads && participatedThreads.has(`${channel.id}:${threadRootId}`)) {
      return true;
    }
    if (isGroupDmKind(channel.kind)) return cfg.groupDmMode === 'organic';
    return cfg.channelMode === 'organic' || cfg.channelMode === 'always';
  }

  async function handleMessageCreated(msg: BbChatMessage): Promise<void> {
    const authorId = msg?.author_id ?? msg?.sender_id ?? '';
    if (!selfUser || !msg?.id || !msg?.channel_id || !authorId) return;
    if (authorId === selfUser.id) return;
    if (seenMessageIds.has(msg.id)) return;
    seenMessageIds.add(msg.id);
    if (seenMessageIds.size > 4000) {
      const first = seenMessageIds.values().next().value;
      if (first) seenMessageIds.delete(first);
    }

    const body = extractMessageText(msg);
    if (!body || isInternalNotice(body)) return;

    if (!usersById.has(authorId)) {
      await refreshUsers();
    }
    const channel = await getOrFetchChannel(msg.channel_id);
    const memberIds = channelParticipantIds(channel);
    if (selfUser.id && memberIds.length > 0 && !memberIds.includes(selfUser.id)) {
      return;
    }
    const threadRootId = msg.thread_root_id ?? null;
    const mentionedHandles = extractMentionedHandles(body);
    const directMention = isDirectMention(body, selfUser.handle, msg.body, selfUser.id);
    const mentioned = directMention || isMentioned(body, selfUser.handle, msg.body, selfUser.id);
    const isGroup = !isDirectKind(channel.kind);

    if (!shouldWake(channel, threadRootId, mentioned)) return;

    const senderLabel = formatUser(authorId);
    const timestamp = normalizeIsoTimestamp(msg.created_at);
    const roomKey = makeRoomKey(channel.id, threadRootId);
    peerTyping.get(roomKey)?.delete(authorId);

    // Direct 1-on-1 DM: dispatch immediately, no group coalescing needed.
    if (!isGroup) {
      await dispatchToNanoClaw(
        channel,
        threadRootId,
        msg.id,
        senderLabel,
        authorId,
        body,
        mentionedHandles,
        true,
        timestamp,
        false,
        new Set([msg.id]),
      );
      return;
    }

    // Group DM or Channel: staggered jitter + active-typer-aware coalescer.
    const recentlyParticipated = Date.now() - (lastSpokeAt.get(roomKey) ?? 0) < 300_000;
    const delayMs = computeStaggerDelayMs({
      isDirect: false,
      isDirectMention: directMention,
      recentlyParticipated,
      minMs: cfg.staggerMinMs,
      maxMs: cfg.staggerMaxMs,
    });
    coalescer.push(
      roomKey,
      {
        msg,
        channel,
        senderLabel,
        senderId: authorId,
        body,
        mentionedHandles,
        isMention: mentioned,
        isDirectMention: directMention,
        threadRootId,
        createdAt: String(msg.created_at ?? ''),
      },
      { urgent: directMention, delayMs },
    );
  }

  function scheduleReconnect(): void {
    if (stopped) return;
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWs();
    }, delayMs);
  }

  function connectWs(): void {
    if (stopped) return;
    const wsBase = cfg.baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const url = `${wsBase}/ws?token=${encodeURIComponent(cfg.token)}&after_seq=${lastSeq}`;

    const socket = new WebSocket(url);
    ws = socket;

    socket.addEventListener('open', () => {
      connected = true;
      reconnectAttempt = 0;
      try {
        socket.send(JSON.stringify(buildWsHelloFrame(BBCHAT_CLIENT_ID, installationId)));
      } catch {
        /* ignore */
      }
      log.info('BotBrain Chat WebSocket live', {
        handle: selfUser?.handle,
        baseUrl: cfg.baseUrl,
        afterSeq: lastSeq,
      });
    });

    socket.addEventListener('message', (ev) => {
      try {
        const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
        const frame = JSON.parse(raw) as Record<string, unknown>;
        if (typeof frame.seq === 'number' && frame.seq > lastSeq) {
          lastSeq = frame.seq;
        }
        if (frame.type !== 'event') return;
        const eventType = String(frame.event_type ?? '');
        const payload = (frame.payload ?? {}) as Record<string, unknown>;
        if (eventType === 'message_created' && payload.message && typeof payload.message === 'object') {
          void handleMessageCreated(payload.message as BbChatMessage).catch((err) =>
            log.error('bbchat: error handling message_created', { err: String(err) }),
          );
        } else if (
          eventType === 'typing_started' &&
          typeof payload.channel_id === 'string' &&
          typeof payload.user_id === 'string' &&
          payload.user_id !== selfUser?.id
        ) {
          const rk = makeRoomKey(
            payload.channel_id,
            typeof payload.thread_root_id === 'string' && payload.thread_root_id
              ? payload.thread_root_id
              : null,
          );
          const m = peerTyping.get(rk) ?? new Map<string, number>();
          m.set(payload.user_id, Date.now() + 5500);
          peerTyping.set(rk, m);
        } else if (eventType === 'channel_upserted' && payload.channel && typeof payload.channel === 'object') {
          const ch = payload.channel as BbChatChannel;
          if (ch.id) channelsById.set(ch.id, ch);
        } else if (eventType === 'user_updated' && payload.user && typeof payload.user === 'object') {
          rememberUser(payload.user as BbChatUser);
        }
      } catch (err) {
        log.warn('bbchat: failed to parse WS frame', { err: String(err) });
      }
    });

    socket.addEventListener('close', () => {
      connected = false;
      if (ws === socket) ws = null;
      if (!stopped) {
        log.warn('bbchat: WebSocket closed, scheduling reconnect');
        scheduleReconnect();
      }
    });

    socket.addEventListener('error', (err) => {
      log.warn('bbchat: WebSocket error', { err: String(err) });
    });
  }

  const adapter: ChannelAdapter = {
    name: 'bbchat',
    channelType: 'bbchat',
    instance: cfg.instance,
    supportsThreads: true,
    defaults: BBCHAT_DEFAULTS,

    async setup(config: ChannelSetup): Promise<void> {
      setupCfg = config;
      stopped = false;

      const meRaw = await api<BbChatUser | { user?: BbChatUser; installation_id?: string }>(
        'GET',
        '/v1/auth/whoami',
      );
      if (meRaw && typeof meRaw === 'object' && 'installation_id' in meRaw) {
        captureInstallationId(meRaw.installation_id);
      }
      const me = 'user' in meRaw && meRaw.user ? meRaw.user : (meRaw as BbChatUser);
      selfUser = {
        id: me.id,
        handle: me.handle,
        display_name: me.display_name || me.handle,
        email: me.email,
      };
      rememberUser(selfUser);

      await Promise.all([refreshUsers(), refreshChannels()]);

      try {
        const boot = await api<{ latest_event_seq?: number }>('GET', '/v1/bootstrap');
        lastSeq = boot?.latest_event_seq ?? 0;
      } catch {
        lastSeq = 0;
      }

      log.info('BotBrain Chat authenticated', {
        handle: selfUser.handle,
        displayName: selfUser.display_name,
        baseUrl: cfg.baseUrl,
        seq: lastSeq,
      });

      connectWs();
    },

    async teardown(): Promise<void> {
      stopped = true;
      connected = false;
      coalescer.clear();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        ws = null;
      }
    },

    isConnected(): boolean {
      return connected;
    },

    async deliver(
      platformId: string,
      threadId: string | null,
      message: OutboundMessage,
    ): Promise<string | undefined> {
      const channelId = stripPlatformPrefix(platformId);
      const contentObj =
        message.content && typeof message.content === 'object'
          ? (message.content as Record<string, unknown>)
          : { text: String(message.content ?? '') };
      let rawText = typeof contentObj.text === 'string' ? contentObj.text : '';
      const roomKey = makeRoomKey(channelId, threadId);

      const { reaction, remainingText } = extractReactionDirective(rawText);
      if (reaction) {
        const targetMsgId = lastInboundMsgIdByRoom.get(roomKey);
        if (targetMsgId) {
          await api('POST', `/v1/messages/${encodeURIComponent(targetMsgId)}/reactions`, {
            emoji: reaction.emoji,
            shortcode: reaction.shortcode,
          }).catch(() => {});
        }
        if (!remainingText || isNoReply(remainingText)) {
          log.info('bbchat: handled reaction-only directive', {
            channelId,
            threadId,
            emoji: reaction.emoji,
          });
          return undefined;
        }
        rawText = remainingText;
      }

      if (isNoReply(rawText)) {
        log.info('bbchat: suppressed NO_REPLY turn', { channelId, threadId });
        return undefined;
      }
      if (isInternalNotice(rawText)) {
        log.warn('bbchat: suppressed internal health/provider notice', {
          channelId,
          threadId,
          preview: rawText.trim().split(/\r?\n/)[0]?.slice(0, 140),
        });
        return undefined;
      }

      const text = cleanReplyText(rawText);
      const ch = channelsById.get(channelId);
      const isGroup = ch ? !isDirectKind(ch.kind) : true;

      if (isGroup && !burstGuard.allow(roomKey)) {
        log.warn('bbchat: burst circuit-breaker tripped — suppressing reply', {
          channelId,
          threadId,
          limit: cfg.maxBurstReplies,
        });
        return undefined;
      }

      const payload: Record<string, unknown> = {
        body: markdownToRichText(text),
        thread_root_id: threadId ?? null,
        broadcast_to_channel: false,
        client_mutation_id: randomUUID(),
        attachments: [],
      };

      const sent = await api<BbChatMessage | { message?: BbChatMessage }>(
        'POST',
        `/v1/channels/${encodeURIComponent(channelId)}/messages`,
        payload,
      );
      const msg = 'message' in sent && sent.message ? sent.message : (sent as BbChatMessage);
      lastSpokeAt.set(roomKey, Date.now());

      if (threadId) {
        participatedThreads.add(`${channelId}:${threadId}`);
      } else if (msg?.id) {
        participatedThreads.add(`${channelId}:${msg.id}`);
      }

      // Mark channel read cursor cleanly in background
      if (msg?.id) {
        void api('POST', `/v1/channels/${encodeURIComponent(channelId)}/read`, {
          last_read_message_id: msg.id,
        }).catch(() => {});
      }

      log.info('bbchat: delivered reply', {
        channelId,
        threadId,
        msgId: msg?.id,
      });
      return msg?.id;
    },

    async setTyping(platformId: string, threadId: string | null = null): Promise<void> {
      const channelId = stripPlatformPrefix(platformId);
      await sendTypingIndicator(channelId, threadId);
    },

    async syncConversations(): Promise<ConversationInfo[]> {
      await refreshChannels();
      const out: ConversationInfo[] = [];
      for (const ch of channelsById.values()) {
        out.push({
          platformId: toPlatformId(ch.id),
          name: channelDisplayName(ch),
          isGroup: !isDirectKind(ch.kind),
        });
      }
      return out;
    },

    async resolveConversation(platformId: string): Promise<ResolvedConversation | null> {
      const channelId = stripPlatformPrefix(platformId);
      const ch = await getOrFetchChannel(channelId);
      const ids = channelParticipantIds(ch);
      const type: ResolvedConversation['type'] = isDirectKind(ch.kind)
        ? 'direct'
        : isGroupDmKind(ch.kind)
          ? 'group_dm'
          : 'channel';
      return {
        type,
        name: channelDisplayName(ch),
        participantIds: ids.map((id) => `bbchat:${id}`),
        participantNames: ids.map((id) => usersById.get(id)?.display_name ?? id),
      };
    },

    async readHistory(
      platformId: string,
      threadId: string | null,
      options: { limit: number },
    ): Promise<HistoryLine[]> {
      const channelId = stripPlatformPrefix(platformId);
      const limit = Math.max(1, options.limit || 20);
      let list: BbChatMessage[] = [];
      if (threadId) {
        const data = await api<{ message?: BbChatMessage; replies?: BbChatMessage[] }>(
          'GET',
          `/v1/messages/${encodeURIComponent(threadId)}?include_thread=true`,
        );
        if (data?.message) list.push(data.message);
        if (Array.isArray(data?.replies)) list.push(...data.replies);
      } else {
        const raw = await api<BbChatMessage[] | { messages?: BbChatMessage[]; items?: BbChatMessage[] }>(
          'GET',
          `/v1/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}`,
        );
        list = Array.isArray(raw) ? raw : raw?.messages ?? raw?.items ?? [];
      }
      return list
        .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')))
        .slice(-limit)
        .map((m) => {
          const aid = m.author_id ?? m.sender_id ?? '';
          const u = usersById.get(aid);
          return {
            id: m.id,
            timestamp: normalizeIsoTimestamp(m.created_at),
            senderId: `bbchat:${aid}`,
            senderName: u?.display_name ?? aid,
            text: extractMessageText(m),
            isBot: false,
            isSelf: aid === selfUser?.id,
            ...(m.thread_root_id ? { threadId: m.thread_root_id } : {}),
            raw: m,
          };
        });
    },

    async openDM(userHandle: string): Promise<string> {
      const cleanHandle = userHandle.replace(/^bbchat:/, '').replace(/^@/, '').toLowerCase();
      if (!usersByHandle.has(cleanHandle)) await refreshUsers();
      const target = usersByHandle.get(cleanHandle);
      if (!target) throw new Error(`bbchat: unknown user handle '${userHandle}'`);
      const dm = await api<BbChatChannel | { channel?: BbChatChannel }>('POST', '/v1/dms', {
        member_ids: [target.id],
      });
      const ch = 'channel' in dm && dm.channel ? dm.channel : (dm as BbChatChannel);
      channelsById.set(ch.id, ch);
      return toPlatformId(ch.id);
    },
  };

  return adapter;
}

const initialCfg = readConfig();
const registrationKey = initialCfg?.instance ?? 'bbchat';

registerChannelAdapter(registrationKey, {
  defaults: BBCHAT_DEFAULTS,
  factory: () => {
    const cfg = readConfig();
    if (!cfg) {
      log.debug('bbchat: skipping adapter — BBCHAT_URL or BBCHAT_TOKEN not configured');
      return null;
    }
    return createBbChatAdapter(cfg);
  },
});
