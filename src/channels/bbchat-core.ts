/**
 * Pure, zero-dependency helpers for the BotBrain Chat NanoClaw channel adapter.
 * Kept independent of NanoClaw host modules so it can be unit-tested standalone
 * as well as imported directly by `src/channels/bbchat.ts`.
 */

export interface BbChatUser {
  id: string;
  handle: string;
  display_name: string;
  email?: string;
}

export interface BbChatChannel {
  id: string;
  kind: 'public' | 'private' | 'dm' | 'group_dm' | string;
  name?: string | null;
  topic?: string | null;
  member_ids?: string[];
  members?: Array<{ id?: string; user_id?: string; handle?: string; display_name?: string }>;
}

export interface BbChatMessage {
  id: string;
  channel_id: string;
  author_id?: string;
  sender_id?: string;
  thread_root_id?: string | null;
  text?: string | null;
  plain_text?: string | null;
  body?: { blocks?: unknown[] } | null;
  blocks?: unknown[] | null;
  attachments?: Array<{ filename?: string; name?: string; mime_type?: string; size_bytes?: number }> | null;
  created_at?: string;
}

export interface RoomContextInput {
  selfName: string;
  selfHandle: string;
  channelId?: string;
  channelKind: string;
  channelName?: string;
  participants: string[];
  senderLabel: string;
  mentionedHandles: string[];
  threadRootId: string | null;
  body: string;
  historyLines?: string[];
  isBatch?: boolean;
  isSessionInit?: boolean;
  membersUpdated?: boolean;
}

const NO_REPLY_PATTERNS = [
  /^\[\[NO_REPLY\]\]$/i,
  /^NO_REPLY$/i,
  /^\[NO_REPLY\]$/i,
  /^<NO_REPLY>$/i,
];

/** Normalize microsecond/offset timestamps to exact JS Date ISO-8601 millisecond UTC format. */
export function normalizeIsoTimestamp(raw?: string | null): string {
  if (raw) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

/** Strip reasoning blocks (e.g. `<think>...</think>`) and normalize whitespace. */
export function cleanReplyText(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // Remove leading/trailing wrapper quotes only if the entire response is a token
  if (/^`+\s*(\[\[)?NO_REPLY(\]\])?\s*`+$/i.test(text)) {
    text = text.replace(/`/g, '').trim();
  }
  return text;
}

const INTERNAL_NOTICE_PREFIXES = [
  '⚡ interrupting current task',
  '↪ redirected current run',
  '[interrupt:',
  'stopped before this turn started.',
  'operation interrupted: retrying empty response',
  '💾 self-improvement review',
  '⚠️ hermes is shutting down',
  '⚠ hermes is shutting down',
  'hermes is shutting down',
  '♻️ gateway online',
  '♻ gateway online',
  'gateway online —',
  'gateway online -',
  'gateway restarting',
  'gateway shutting down',
];

const EXACT_STATUS_PHRASES = [
  'compressing context',
  'context compacted',
  'context compressed',
  'unable to compact context',
  'failed to compact context',
  'compacting context',
  'compacting conversation',
  'compacting history',
  'compacting session',
  'compacting memory',
  'conversation compacted',
  'session compacted',
  'summarizing context',
  'summarizing conversation',
];

const PROVIDER_ERROR_PREFIXES = [
  '⚠️ error:',
  '⚠ error:',
  '❌ error:',
  'the model request failed.',
  'cannot reach the model provider',
  'failed to reach model provider',
  'model provider error',
  'provider error:',
  'upstream provider error',
  'llm request failed',
  'api request failed',
];

function lineIsStatusNotice(ln: string): boolean {
  if (INTERNAL_NOTICE_PREFIXES.some((p) => ln.startsWith(p))) return true;
  if (PROVIDER_ERROR_PREFIXES.some((p) => ln.startsWith(p))) return true;
  return EXACT_STATUS_PHRASES.some(
    (phrase) =>
      ln === phrase ||
      (ln.startsWith(phrase) && '.!:([—-'.includes(ln[phrase.length] ?? '')),
  );
}

/** True when text is a harness health/compaction/provider-error notice that should stay in logs. */
export function isInternalNotice(raw: string): boolean {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean);
  if (lines.length === 0) return false;
  if (PROVIDER_ERROR_PREFIXES.some((p) => lines[0]!.startsWith(p))) return true;
  return lines.every(lineIsStatusNotice);
}

/** True when the agent chose to stay silent (`NO_REPLY` / `[[NO_REPLY]]` / empty). */
export function isNoReply(raw: string): boolean {
  const cleaned = cleanReplyText(raw);
  if (!cleaned) return true;
  if (NO_REPLY_PATTERNS.some((re) => re.test(cleaned))) return true;
  // Also catch subtle variants like "NO_REPLY." or "[[NO_REPLY]] (nothing to add)"
  if (/^(\[\[)?NO_REPLY(\]\])?[\s.!?:—-]*$/i.test(cleaned)) return true;
  return false;
}

/** Extract readable Slack-style markdown text from BotBrain Chat rich-text blocks. */
export function extractInlineText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as Record<string, unknown>;
  const type = String(n.type ?? n.kind ?? '');
  if (typeof n.text === 'string') {
    const marks = Array.isArray(n.marks) ? n.marks.map(String) : [];
    let t = n.text;
    if (marks.includes('code')) t = `\`${t}\``;
    if (marks.includes('bold')) t = `*${t}*`;
    if (marks.includes('italic')) t = `_${t}_`;
    if (marks.includes('strike')) t = `~${t}~`;
    return t;
  }
  if (type === 'mention' || type === 'user_mention') {
    const handle = String(n.handle ?? n.label ?? n.user_id ?? '');
    return handle ? (handle.startsWith('@') ? handle : `@${handle}`) : '';
  }
  if (type === 'channel_mention') {
    const name = String(n.name ?? n.channel_id ?? '');
    return name ? `#${name}` : '';
  }
  if (type === 'emoji') {
    const sc = String(n.shortcode ?? n.name ?? '');
    return sc ? `:${sc}:` : '';
  }
  if (type === 'link') {
    const url = String(n.url ?? n.href ?? '');
    const label = typeof n.label === 'string' ? n.label : url;
    return label && label !== url ? `${label} (${url})` : url;
  }
  if (type === 'linebreak' || type === 'hard_break') return '\n';
  if (Array.isArray(n.children)) return n.children.map(extractInlineText).join('');
  if (Array.isArray(n.inlines)) return n.inlines.map(extractInlineText).join('');
  return '';
}

export function extractBlockText(block: unknown): string {
  if (!block || typeof block !== 'object') return '';
  const b = block as Record<string, unknown>;
  const type = String(b.type ?? b.kind ?? '');
  if (type === 'code_block' || type === 'code') {
    const lang = typeof b.language === 'string' ? b.language : '';
    const code = typeof b.code === 'string' ? b.code : typeof b.text === 'string' ? b.text : '';
    return `\`\`\`${lang}\n${code}\n\`\`\``;
  }
  if (type === 'quote' || type === 'blockquote') {
    const inner = Array.isArray(b.blocks)
      ? b.blocks.map(extractBlockText).join('\n')
      : Array.isArray(b.inlines)
        ? b.inlines.map(extractInlineText).join('')
        : Array.isArray(b.children)
          ? b.children.map(extractInlineText).join('')
          : String(b.text ?? '');
    return inner
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');
  }
  if (type === 'list' || type === 'bullet_list' || type === 'ordered_list') {
    const items = Array.isArray(b.items) ? b.items : Array.isArray(b.children) ? b.children : [];
    const ordered = type === 'ordered_list' || b.ordered === true;
    return items
      .map((item, idx) => {
        const prefix = ordered ? `${idx + 1}. ` : '- ';
        const line = typeof item === 'string' ? item : extractInlineText(item) || extractBlockText(item);
        return `${prefix}${line}`;
      })
      .join('\n');
  }
  if (Array.isArray(b.inlines)) return b.inlines.map(extractInlineText).join('');
  if (Array.isArray(b.children)) return b.children.map(extractInlineText).join('');
  if (typeof b.text === 'string') return b.text;
  return '';
}

export function extractMessageText(msg: BbChatMessage): string {
  const parts: string[] = [];
  if (typeof msg.plain_text === 'string' && msg.plain_text.trim()) {
    parts.push(msg.plain_text.trim());
  } else if (typeof msg.text === 'string' && msg.text.trim()) {
    parts.push(msg.text.trim());
  } else if (Array.isArray(msg.body?.blocks) && msg.body.blocks.length > 0) {
    const rendered = msg.body.blocks.map(extractBlockText).filter(Boolean).join('\n').trim();
    if (rendered) parts.push(rendered);
  } else if (Array.isArray(msg.blocks) && msg.blocks.length > 0) {
    const rendered = msg.blocks.map(extractBlockText).filter(Boolean).join('\n').trim();
    if (rendered) parts.push(rendered);
  }

  if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
    const names = msg.attachments
      .map((a) => a.filename || a.name || 'attachment')
      .filter(Boolean);
    if (names.length > 0) {
      parts.push(`[Attachments: ${names.join(', ')}]`);
    }
  }

  return parts.join('\n').trim();
}

/** Convert Markdown / Slack mrkdwn text into BotBrain Chat RichTextDocument JSON. */
export function markdownToRichText(text: string): { blocks: unknown[] } {
  const makeText = (
    val: string,
    style: { bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean } = {},
  ) => ({
    type: 'text',
    text: val,
    style: {
      bold: Boolean(style.bold),
      italic: Boolean(style.italic),
      strike: Boolean(style.strike),
      code: Boolean(style.code),
    },
  });

  const parseInlines = (line: string): unknown[] => {
    const re =
      /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(~~[^~\n]+~~)|(~[^~\n]+~)|((?<!\w)_[^_\n]+_(?!\w))|(\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/g;
    const nodes: unknown[] = [];
    let pos = 0;
    for (const m of line.matchAll(re)) {
      const idx = m.index ?? 0;
      if (idx > pos) nodes.push(makeText(line.slice(pos, idx)));
      if (m[1]) nodes.push(makeText(m[1].slice(1, -1), { code: true }));
      else if (m[2]) nodes.push(makeText(m[2].slice(2, -2), { bold: true }));
      else if (m[3]) nodes.push(makeText(m[3].slice(1, -1), { bold: true }));
      else if (m[4]) nodes.push(makeText(m[4].slice(2, -2), { strike: true }));
      else if (m[5]) nodes.push(makeText(m[5].slice(1, -1), { strike: true }));
      else if (m[6]) nodes.push(makeText(m[6].slice(1, -1), { italic: true }));
      else if (m[7]) nodes.push({ type: 'link', url: m[9], label: m[8] });
      pos = idx + m[0].length;
    }
    if (pos < line.length) nodes.push(makeText(line.slice(pos)));
    if (nodes.length === 0) nodes.push(makeText(''));
    return nodes;
  };

  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks: unknown[] = [];
  let i = 0;
  while (i < lines.length) {
    const stripped = lines[i]!.trim();
    if (!stripped) {
      i += 1;
      continue;
    }
    if (stripped.startsWith('```')) {
      const lang = stripped.slice(3).trim() || null;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code_block', language: lang, code: codeLines.join('\n') });
      continue;
    }
    if (stripped.startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const inlines: unknown[] = [];
      qLines.forEach((ql, idx) => {
        if (idx > 0) inlines.push({ type: 'line_break' });
        inlines.push(...parseInlines(ql));
      });
      blocks.push({ type: 'quote', inlines });
      continue;
    }
    if (/^[-*•]\s+/.test(stripped)) {
      const items: unknown[][] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i]!.trim())) {
        items.push(parseInlines(lines[i]!.trim().replace(/^[-*•]\s+/, '')));
        i += 1;
      }
      blocks.push({ type: 'bullet_list', items });
      continue;
    }
    const ord = stripped.match(/^(\d+)[.)]\s+/);
    if (ord) {
      const start = Number.parseInt(ord[1]!, 10) || 1;
      const items: unknown[][] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i]!.trim())) {
        items.push(parseInlines(lines[i]!.trim().replace(/^\d+[.)]\s+/, '')));
        i += 1;
      }
      blocks.push({ type: 'ordered_list', start, items });
      continue;
    }
    const heading = stripped.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      blocks.push({ type: 'paragraph', inlines: [makeText(heading[1]!.trim(), { bold: true })] });
      i += 1;
      continue;
    }
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      const cs = cur.trim();
      if (
        !cs ||
        cs.startsWith('```') ||
        cs.startsWith('>') ||
        /^[-*•]\s+/.test(cs) ||
        /^\d+[.)]\s+/.test(cs) ||
        /^#{1,6}\s+/.test(cs)
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    const inlines: unknown[] = [];
    paraLines.forEach((pl, idx) => {
      if (idx > 0) inlines.push({ type: 'line_break' });
      inlines.push(...parseInlines(pl));
    });
    blocks.push({ type: 'paragraph', inlines });
  }

  if (blocks.length === 0) {
    blocks.push({ type: 'paragraph', inlines: [makeText('')] });
  }
  return { blocks };
}

/** Extract unique @handles mentioned in message text. */
export function extractMentionedHandles(text: string): string[] {
  const matches = text.matchAll(/(^|[\s([{"'.,;!?])@([a-zA-Z0-9._-]+)/g);
  const seen = new Set<string>();
  for (const m of matches) {
    if (m[2]) seen.add(m[2].toLowerCase());
  }
  return [...seen];
}

/** True if message mentions the agent by @handle or broadcast (@channel/@here/@everyone). */
export function isMentioned(text: string, selfHandle: string): boolean {
  const handles = extractMentionedHandles(text);
  const self = selfHandle.toLowerCase();
  return (
    handles.includes(self) ||
    handles.includes('channel') ||
    handles.includes('here') ||
    handles.includes('everyone')
  );
}

export const MAX_INLINE_MEMBERS = 20;

export function formatRoomIdLabel(channelKind: string, channelId = '', channelName = ''): string {
  const kind = String(channelKind || 'public');
  const idPart = channelId ? ` id=${channelId}` : '';
  if (kind === 'direct' || kind === 'dm') return `dm${idPart}`;
  if (kind === 'group_direct' || kind === 'group_dm') return `group_dm${idPart}`;
  const slug = String(channelName || '').replace(/^#/, '').trim();
  if (kind === 'private') return `${slug ? `private:#${slug}` : 'private'}${idPart}`;
  return `${slug ? `#${slug}` : kind}${idPart}`;
}

export function formatMembersSummary(participants: string[] = [], maxInline = MAX_INLINE_MEMBERS): string {
  const unique = [...new Set(participants.map((p) => String(p || '').trim()).filter(Boolean))].sort();
  if (unique.length === 0) return '';
  if (unique.length > maxInline) return `${unique.length} members`;
  return unique.join(', ');
}

/**
 * Format compact session-init + lightweight per-turn BotBrain Chat prompts.
 *
 * - Turn 1 (`isSessionInit=true`): emits a single `[bbchat session: ...]` header anchored by channel ID.
 * - Membership change (`membersUpdated=true`): emits a 1-line `[bbchat members: ...]` delta.
 * - Subsequent turns: emits only `Sender (@handle): message` (plus `[mentions: ...]` if present).
 */
export function formatRoomContext(input: RoomContextInput): string {
  const isSessionInit = input.isSessionInit ?? true;
  const membersSummary = formatMembersSummary(input.participants);
  const lines: string[] = [];

  if (isSessionInit) {
    const parts: string[] = [
      `you=${input.selfName} (@${input.selfHandle})`,
      `room=${formatRoomIdLabel(input.channelKind, input.channelId ?? '', input.channelName ?? '')}`,
    ];
    if (membersSummary) parts.push(`members=${membersSummary}`);
    if (input.threadRootId) parts.push(`thread=${input.threadRootId}`);
    lines.push(`[bbchat session: ${parts.join(' | ')}]`);
  } else if (input.membersUpdated && membersSummary) {
    lines.push(`[bbchat members: ${membersSummary}]`);
  }

  if (input.historyLines && input.historyLines.length > 0) {
    lines.push('[recent room messages]');
    for (const h of input.historyLines) lines.push(h);
    lines.push('[new message(s)]');
  }

  if (input.mentionedHandles.length > 0) {
    lines.push(`[mentions: ${input.mentionedHandles.map((h) => `@${h}`).join(', ')}]`);
  }

  if (input.isBatch) {
    lines.push(input.body);
  } else {
    lines.push(input.senderLabel ? `${input.senderLabel}: ${input.body}` : input.body);
  }
  return lines.join('\n');
}

export interface CoalescedEntry<T> {
  item: T;
}

/**
 * Leading-edge + trailing group coalescer.
 *
 * - First message in a quiet room flushes immediately (0 ms latency).
 * - Additional messages arriving within `debounceMs` are buffered and flushed
 *   together as a single trailing batch once the room settles, preventing
 *   N-way amplification storms when multiple agents answer in parallel.
 */
export class GroupCoalescer<T> {
  private readonly debounceMs: number;
  private readonly onFlush: (key: string, items: T[]) => void | Promise<void>;
  private readonly lastFlushAt = new Map<string, number>();
  private readonly buffers = new Map<string, T[]>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(debounceMs: number, onFlush: (key: string, items: T[]) => void | Promise<void>) {
    this.debounceMs = Math.max(0, debounceMs);
    this.onFlush = onFlush;
  }

  push(key: string, item: T): void {
    if (this.debounceMs === 0) {
      void this.onFlush(key, [item]);
      return;
    }

    const now = Date.now();
    const last = this.lastFlushAt.get(key) ?? 0;
    const hasPending = this.timers.has(key);

    // Leading edge: quiet room -> immediate flush!
    if (!hasPending && now - last >= this.debounceMs) {
      this.lastFlushAt.set(key, now);
      void this.onFlush(key, [item]);
      return;
    }

    // Trailing window: buffer and reset timer.
    const buf = this.buffers.get(key) ?? [];
    buf.push(item);
    this.buffers.set(key, buf);

    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.timers.delete(key);
      const items = this.buffers.get(key) ?? [];
      this.buffers.delete(key);
      if (items.length > 0) {
        this.lastFlushAt.set(key, Date.now());
        void this.onFlush(key, items);
      }
    }, this.debounceMs);
    this.timers.set(key, timer);
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.buffers.clear();
  }
}

/**
 * Safety burst circuit-breaker to prevent runaway multi-agent loops even if
 * a model ignores `NO_REPLY` etiquette.
 */
export class BurstGuard {
  private readonly maxReplies: number;
  private readonly windowMs: number;
  private readonly timestamps = new Map<string, number[]>();

  constructor(maxReplies = 4, windowMs = 60_000) {
    this.maxReplies = maxReplies;
    this.windowMs = windowMs;
  }

  /** Returns true if a reply is allowed, recording the timestamp. */
  allow(roomKey: string, now = Date.now()): boolean {
    if (this.maxReplies <= 0) return true;
    const cutoff = now - this.windowMs;
    const list = (this.timestamps.get(roomKey) ?? []).filter((ts) => ts > cutoff);
    if (list.length >= this.maxReplies) {
      this.timestamps.set(roomKey, list);
      return false;
    }
    list.push(now);
    this.timestamps.set(roomKey, list);
    return true;
  }

  reset(roomKey: string): void {
    this.timestamps.delete(roomKey);
  }
}
