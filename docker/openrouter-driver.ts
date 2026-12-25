/**
 * Container-native OpenRouter SessionDriver for NanoClaw v2.
 *
 * Designed for multi-agent Docker deployments where each NanoClaw host ALREADY
 * runs inside its own isolated Docker container (avoiding Docker-in-Docker or
 * privileged `/var/run/docker.sock` mounting).
 *
 * Uses NanoClaw's official `registerSessionDriver()` seam and speaks NanoClaw's
 * native Two-Level SQLite Mailbox (`inbound.db` / `outbound.db`) verbatim so
 * `src/router.ts`, `src/session-manager.ts`, `src/delivery.ts`, and
 * `src/channels/bbchat.ts` all run 100% unmodified.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

import { log } from '../log.js';
import { OUTBOUND_SCHEMA } from '../mailbox/sqlite/schema.js';
import { registerSessionDriver } from './driver-registry.js';
import type {
  DriverCapabilities,
  MountPolicy,
  SessionDriver,
  SessionEvent,
  SessionHandle,
  SessionSnapshot,
  SessionSpec,
  SessionStatus,
  SessionWatch,
} from './types.js';

interface InboundRow {
  id: string;
  seq: number | null;
  kind: string;
  timestamp: string;
  status: string;
  trigger: number;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  content: string;
}

interface OutboundRow {
  id: string;
  seq: number | null;
  timestamp: string;
  kind: string;
  content: string;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

function sessionMapKey(key: { installSlug: string; agentGroupId: string; sessionId: string }): string {
  return `${key.installSlug}:${key.agentGroupId}:${key.sessionId}`;
}

function extractTextFromJson(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.text === 'string') return parsed.text;
    return raw;
  } catch {
    return raw;
  }
}

function loadSystemPrompt(spec: SessionSpec): string {
  const sections: string[] = [];
  const agentContainer = spec.containers.find((c) => c.role === 'agent') ?? spec.containers[0];
  const mounts = agentContainer?.mounts ?? [];

  const claudeMount = mounts.find((m) => m.containerPath.endsWith('/CLAUDE.md'));
  if (claudeMount && fs.existsSync(claudeMount.hostPath)) {
    const content = fs.readFileSync(claudeMount.hostPath, 'utf8').trim();
    if (content) sections.push(content);
  } else {
    const groupMount = mounts.find((m) => m.containerPath === '/workspace/agent');
    if (groupMount) {
      const candidate = path.join(groupMount.hostPath, 'CLAUDE.md');
      if (fs.existsSync(candidate)) {
        const content = fs.readFileSync(candidate, 'utf8').trim();
        if (content) sections.push(content);
      }
    }
  }

  // Always include canonical bbchat-etiquette + bbchat-nanoclaw-skill instructions if present
  const etiquettePath = path.resolve(process.cwd(), 'container', 'skills', 'bbchat-etiquette', 'SKILL.md');
  if (fs.existsSync(etiquettePath)) {
    const etiquetteText = fs.readFileSync(etiquettePath, 'utf8').trim();
    if (etiquetteText && !sections.some((s) => s.includes('Read the Room Before Speaking'))) {
      sections.push(etiquetteText);
    }
  }

  const skillPath = path.resolve(process.cwd(), 'container', 'skills', 'bbchat-nanoclaw-skill', 'SKILL.md');
  if (fs.existsSync(skillPath)) {
    const skillText = fs.readFileSync(skillPath, 'utf8').trim();
    if (skillText && !sections.some((s) => s.includes('BotBrain Chat Multi-Participant Etiquette'))) {
      sections.push(skillText);
    }
  }

  return sections.join('\n\n---\n\n') || 'You are a helpful AI assistant running on NanoClaw.';
}

async function callOpenRouter(messages: ChatMessage[]): Promise<string> {
  const apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
  const model = (process.env.OPENROUTER_MODEL || 'openai/gpt-4.1').trim();
  const baseUrl = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');

  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is required for openrouter-inprocess NanoClaw driver');
  }

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://botbrain.chat',
      'X-Title': 'NanoClaw BotBrain Chat Agent',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.4,
      max_tokens: 800,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`OpenRouter API error (${res.status}): ${detail.slice(0, 300)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  return (data.choices?.[0]?.message?.content ?? '').trim();
}

class InProcessSessionRunner implements SessionHandle {
  readonly key: SessionSpec['key'];
  readonly name: string;
  private readonly spec: SessionSpec;
  private readonly sessDir: string;
  private readonly onNotify: (ev: SessionEvent) => void;

  private phase: 'ready' | 'running' | 'stopped' = 'ready';
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private inboundDb: Database.Database | null = null;
  private outboundDb: Database.Database | null = null;

  constructor(spec: SessionSpec, onNotify: (ev: SessionEvent) => void) {
    this.spec = spec;
    this.key = spec.key;
    this.name = `openrouter-${spec.key.sessionId.slice(0, 12)}`;
    this.onNotify = onNotify;

    const agentContainer = spec.containers.find((c) => c.role === 'agent') ?? spec.containers[0];
    const wsMount = agentContainer?.mounts.find((m) => m.containerPath === '/workspace');
    if (!wsMount) {
      throw new Error(`openrouter-inprocess: missing /workspace mount for session ${spec.key.sessionId}`);
    }
    this.sessDir = wsMount.hostPath;
  }

  async start(): Promise<void> {
    if (this.phase === 'running') return;
    fs.mkdirSync(this.sessDir, { recursive: true });

    const inPath = path.join(this.sessDir, 'inbound.db');
    const outPath = path.join(this.sessDir, 'outbound.db');

    this.outboundDb = new Database(outPath);
    this.outboundDb.pragma('journal_mode = WAL');
    this.outboundDb.exec(OUTBOUND_SCHEMA);

    this.inboundDb = new Database(inPath, { readonly: true });

    this.phase = 'running';
    this.onNotify({ key: this.key, kind: 'phase' });

    log.info('openrouter-inprocess session started', {
      sessionId: this.key.sessionId,
      sessDir: this.sessDir,
      model: process.env.OPENROUTER_MODEL || 'openai/gpt-4.1',
    });

    // Immediate tick + fast 250ms poll loop
    void this.tick();
    this.pollTimer = setInterval(() => {
      void this.tick();
    }, 250);
  }

  async status(): Promise<SessionStatus> {
    if (this.phase === 'running') return { phase: 'running' };
    if (this.phase === 'ready') return { phase: 'ready' };
    return { phase: 'stopped' };
  }

  async stop(_reason: string): Promise<void> {
    if (this.phase === 'stopped') return;
    this.phase = 'stopped';
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    try {
      this.inboundDb?.close();
    } catch {
      /* ignore */
    }
    try {
      this.outboundDb?.close();
    } catch {
      /* ignore */
    }
    this.inboundDb = null;
    this.outboundDb = null;
    this.onNotify({ key: this.key, kind: 'terminal' });
  }

  execSpec(command: string[]) {
    return {
      bin: command[0] ?? 'sh',
      argsTty: command.slice(1),
      argsPlain: command.slice(1),
    };
  }

  private buildConversationHistory(upToId: string): ChatMessage[] {
    const messages: ChatMessage[] = [{ role: 'system', content: loadSystemPrompt(this.spec) }];
    if (!this.inboundDb || !this.outboundDb) return messages;

    const inRows = this.inboundDb
      .prepare(
        `SELECT id, seq, kind, timestamp, content FROM messages_in
          WHERE kind IN ('chat', 'chat-sdk')
          ORDER BY COALESCE(seq, 0) ASC, timestamp ASC`,
      )
      .all() as InboundRow[];

    const outRows = this.outboundDb
      .prepare(
        `SELECT id, seq, timestamp, kind, content FROM messages_out
          WHERE kind IN ('chat', 'reply')
          ORDER BY COALESCE(seq, 0) ASC, timestamp ASC`,
      )
      .all() as OutboundRow[];

    type TimelineItem = { ts: string; role: 'user' | 'assistant'; text: string; id: string };
    const timeline: TimelineItem[] = [];

    for (const r of inRows) {
      const text = extractTextFromJson(r.content).trim();
      if (text) timeline.push({ ts: r.timestamp, role: 'user', text, id: r.id });
      if (r.id === upToId) break;
    }
    for (const r of outRows) {
      const text = extractTextFromJson(r.content).trim();
      if (text) timeline.push({ ts: r.timestamp, role: 'assistant', text, id: r.id });
    }

    timeline.sort((a, b) => a.ts.localeCompare(b.ts));
    for (const item of timeline.slice(-30)) {
      messages.push({ role: item.role, content: item.text });
    }
    return messages;
  }

  private async tick(): Promise<void> {
    if (this.busy || this.phase !== 'running' || !this.inboundDb || !this.outboundDb) return;
    this.busy = true;
    try {
      const ackedRows = this.outboundDb
        .prepare('SELECT message_id FROM processing_ack')
        .all() as Array<{ message_id: string }>;
      const acked = new Set(ackedRows.map((r) => r.message_id));

      const pending = this.inboundDb
        .prepare(
          `SELECT id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content
             FROM messages_in
            WHERE status = 'pending' AND trigger = 1
            ORDER BY COALESCE(seq, 0) ASC, timestamp ASC
            LIMIT 10`,
        )
        .all() as InboundRow[];

      const due = pending.filter((row) => !acked.has(row.id));
      if (due.length === 0) return;

      for (const row of due) {
        if (this.phase !== 'running') break;
        const nowIso = new Date().toISOString();
        this.outboundDb
          .prepare(
            `INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed)
             VALUES (?, 'processing', ?)`,
          )
          .run(row.id, nowIso);

        const startedAt = Date.now();
        try {
          const history = this.buildConversationHistory(row.id);
          const reply = await callOpenRouter(history);
          const durationMs = Date.now() - startedAt;

          const nextSeqRow = this.outboundDb
            .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages_out')
            .get() as { next_seq: number };
          const outId = `out-${randomUUID()}`;
          const doneIso = new Date().toISOString();

          this.outboundDb
            .prepare(
              `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, platform_id, channel_type, thread_id, content)
               VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?)`,
            )
            .run(
              outId,
              nextSeqRow.next_seq,
              row.id,
              doneIso,
              row.platform_id,
              row.channel_type,
              row.thread_id,
              JSON.stringify({ text: reply || 'NO_REPLY' }),
            );

          this.outboundDb
            .prepare(
              `INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed)
               VALUES (?, 'completed', ?)`,
            )
            .run(row.id, doneIso);

          log.info('openrouter-inprocess turn completed', {
            sessionId: this.key.sessionId,
            inId: row.id,
            outId,
            durationMs,
            replyPreview: (reply || 'NO_REPLY').slice(0, 100),
          });
        } catch (err) {
          log.error('openrouter-inprocess turn failed', {
            sessionId: this.key.sessionId,
            inId: row.id,
            err: String(err),
          });
          this.outboundDb
            .prepare(
              `INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed)
               VALUES (?, 'failed', ?)`,
            )
            .run(row.id, new Date().toISOString());
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

function createOpenRouterDriver(_policy: MountPolicy): SessionDriver {
  const handles = new Map<string, InProcessSessionRunner>();
  const watchers = new Set<(ev: SessionEvent) => void>();

  const notify = (ev: SessionEvent): void => {
    for (const cb of watchers) {
      try {
        cb(ev);
      } catch {
        /* ignore */
      }
    }
  };

  return {
    kind: 'openrouter-inprocess',
    capabilities(): DriverCapabilities {
      return {
        isolationTiers: ['container'],
        admissionEnforced: false,
        networkPolicy: 'topology',
        encryptedVolumes: false,
        unrealized: ['pidsLimit', 'shmSizeMb'],
        sharedNetworkNamespace: true,
        auxiliaryContainers: false,
        imageBuild: false,
      };
    },
    async ensureReady(): Promise<void> {
      if (!(process.env.OPENROUTER_API_KEY || '').trim()) {
        throw new Error('openrouter-inprocess driver requires OPENROUTER_API_KEY');
      }
      log.info('openrouter-inprocess driver ready', {
        model: process.env.OPENROUTER_MODEL || 'openai/gpt-4.1',
      });
    },
    async prepare(spec: SessionSpec): Promise<SessionHandle> {
      const mapKey = sessionMapKey(spec.key);
      const existing = handles.get(mapKey);
      if (existing) {
        const st = await existing.status();
        if (st.phase === 'running' || st.phase === 'ready') return existing;
      }
      const runner = new InProcessSessionRunner(spec, notify);
      handles.set(mapKey, runner);
      return runner;
    },
    async listSessions(installSlug: string): Promise<SessionSnapshot[]> {
      const out: SessionSnapshot[] = [];
      for (const runner of handles.values()) {
        if (runner.key.installSlug !== installSlug) continue;
        const st = await runner.status();
        out.push({
          handle: runner,
          phase: st.phase === 'running' ? 'running' : st.phase === 'ready' ? 'starting' : 'terminal',
        });
      }
      return out;
    },
    watchSessions(_installSlug: string, onEvent: (ev: SessionEvent) => void): SessionWatch {
      watchers.add(onEvent);
      return {
        stop: () => {
          watchers.delete(onEvent);
        },
      };
    },
    async reapResidue(): Promise<void> {
      // Nothing to reap in-process
    },
  };
}

registerSessionDriver('openrouter-inprocess', createOpenRouterDriver);
