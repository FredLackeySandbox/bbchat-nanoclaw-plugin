import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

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
  formatRoomContext,
  isDirectMention,
  isInternalNotice,
  isMentioned,
  isNoReply,
  loadInstallationId,
  markdownToRichText,
  normalizeInstallationId,
  normalizeIsoTimestamp,
  saveInstallationId,
} from '../src/channels/bbchat-core.ts';

describe('bbchat-core helpers', () => {
  it('suppresses NO_REPLY variants and strips <think> tags', () => {
    assert.equal(isNoReply('NO_REPLY'), true);
    assert.equal(isNoReply('[[NO_REPLY]]'), true);
    assert.equal(isNoReply('  `NO_REPLY`  '), true);
    assert.equal(isNoReply('<think>just a teammate check-in</think>\nNO_REPLY'), true);
    assert.equal(isNoReply('   '), true);
    assert.equal(isNoReply('Hello Alice!'), false);
    assert.equal(cleanReplyText('<think>plan</think>Hello!'), 'Hello!');
    assert.equal(isInternalNotice('Compressing context...'), true);
    assert.equal(isInternalNotice('Compressing context...\n\nContext compacted.'), true);
    assert.equal(isInternalNotice('Unable to compact context.'), true);
    assert.equal(
      isInternalNotice('⚠️ Error: Cannot reach the model provider at https://openrouter.ai/api/v1/chat/completions.\nDetail line'),
      true,
    );
    assert.equal(
      isInternalNotice('The model request failed. Check the provider configuration or service status and try again.'),
      true,
    );
    assert.equal(isInternalNotice('Hello! Compressing context in distributed systems is interesting.'), false);
  });

  it('extracts text from plain_text, blocks, and attachments', () => {
    assert.equal(
      extractMessageText({
        id: '1',
        channel_id: 'c1',
        sender_id: 'u1',
        blocks: [
          {
            type: 'paragraph',
            inlines: [
              { type: 'text', text: 'Hi ' },
              { type: 'mention', handle: 'edsger' },
              { type: 'text', text: ' check ' },
              { type: 'text', text: 'this', marks: ['bold'] },
            ],
          },
        ],
        attachments: [{ filename: 'spec.pdf' }],
      }),
      'Hi @edsger check *this*\n[Attachments: spec.pdf]',
    );
  });

  it('distinguishes direct handle/AST mentions from broadcast mentions', () => {
    assert.deepEqual(extractMentionedHandles('Hey @Edsger and @barbara!'), ['edsger', 'barbara']);
    assert.equal(isDirectMention('Hey @edsger can you review?', 'edsger'), true);
    assert.equal(
      isDirectMention('Hey!', 'edsger', { blocks: [{ type: 'mention', user_id: 'u-edsger' }] }, 'u-edsger'),
      true,
    );
    assert.equal(isDirectMention('Attention @channel please', 'edsger'), false);
    assert.equal(isDirectMention('Attention @here please', 'edsger'), false);
    assert.equal(isDirectMention('Attention @everyone please', 'edsger'), false);

    assert.equal(isMentioned('Hey @edsger can you review?', 'edsger'), true);
    assert.equal(isMentioned('Attention @channel please', 'edsger'), true);
    assert.equal(isMentioned('Hey @barbara only', 'edsger'), false);
  });

  it('computes staggered jitter delays (0ms for DM/direct mention, staggered otherwise)', () => {
    assert.equal(computeStaggerDelayMs({ isDirect: true, isDirectMention: false }), 0);
    assert.equal(computeStaggerDelayMs({ isDirect: false, isDirectMention: true }), 0);
    assert.equal(
      computeStaggerDelayMs({
        isDirect: false,
        isDirectMention: false,
        recentlyParticipated: true,
        random: () => 0.5,
      }),
      2350,
    );
    assert.equal(
      computeStaggerDelayMs({
        isDirect: false,
        isDirectMention: false,
        recentlyParticipated: false,
        minMs: 2000,
        maxMs: 10000,
        random: () => 0,
      }),
      2000,
    );
    assert.equal(
      computeStaggerDelayMs({
        isDirect: false,
        isDirectMention: false,
        recentlyParticipated: false,
        minMs: 2000,
        maxMs: 10000,
        random: () => 1,
      }),
      10000,
    );
  });

  it('extracts [[REACT:...]] directives cleanly', () => {
    const r1 = extractReactionDirective('[[REACT:👍]]');
    assert.deepEqual(r1.reaction, { emoji: '👍', shortcode: 'thumbsup' });
    assert.equal(r1.remainingText, '');

    const r2 = extractReactionDirective('[[REACT:eyes]] Looking now');
    assert.deepEqual(r2.reaction, { emoji: '👀', shortcode: 'eyes' });
    assert.equal(r2.remainingText, 'Looking now');
  });

  it('formats compact session-init, live room updates, and active typers', () => {
    const init = formatRoomContext({
      selfName: 'Edsger Dijkstra',
      selfHandle: 'edsger',
      channelId: '01a2a281-0000-0000-0000-000000000001',
      channelKind: 'group_dm',
      channelName: 'Edsger Dijkstra, Barbara Liskov',
      participants: ['Alice (@alice)', 'Edsger Dijkstra (@edsger)', 'Barbara Liskov (@barbara)'],
      senderLabel: 'Alice (@alice)',
      mentionedHandles: [],
      threadRootId: null,
      body: 'Good afternoon team!',
      isSessionInit: true,
    });
    assert.equal(
      init,
      '[bbchat session: you=Edsger Dijkstra (@edsger) | room=group_dm id=01a2a281-0000-0000-0000-000000000001 | members=Alice (@alice), Barbara Liskov (@barbara), Edsger Dijkstra (@edsger)]\nAlice (@alice): Good afternoon team!',
    );

    const delta = formatRoomContext({
      selfName: 'Edsger Dijkstra',
      selfHandle: 'edsger',
      channelId: '01a2a281-0000-0000-0000-000000000001',
      channelKind: 'group_dm',
      participants: ['Alice (@alice)', 'Edsger Dijkstra (@edsger)', 'Barbara Liskov (@barbara)'],
      senderLabel: 'Barbara Liskov (@barbara)',
      mentionedHandles: [],
      threadRootId: null,
      body: 'Hi Alice!',
      roomUpdateLines: ['- Alice (@alice): Thanks Barbara!'],
      activeTypers: ['Grace Hopper (@grace)'],
      isSessionInit: false,
      membersUpdated: false,
    });
    assert.ok(delta.includes('[room activity while you waited]'));
    assert.ok(delta.includes('- Alice (@alice): Thanks Barbara!'));
    assert.ok(delta.includes('[[REACT:👍]]'));
    assert.ok(delta.includes('[currently typing: Grace Hopper (@grace)]'));
  });

  it('staggers non-direct messages, defers while peers type, and flushes urgent mentions immediately', async () => {
    const batches = [];
    let typing = true;
    let polls = 0;
    const coalescer = new GroupCoalescer(
      40,
      (_key, items) => {
        batches.push(items);
      },
      {
        typingHoldMaxMs: 300,
        typingStepMinMs: 30,
        typingStepMaxMs: 35,
        isPeerTyping: async () => {
          polls += 1;
          if (polls >= 2) typing = false;
          return typing;
        },
      },
    );

    // Non-direct broadcast/ambient message must NOT fire immediately at 0ms
    coalescer.push('room1', 'msg-1', { urgent: false, delayMs: 40 });
    assert.equal(batches.length, 0);

    // Still deferred while peer is typing
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(batches.length, 0);

    // Coalesces follow-up and flushes once peer stops typing
    coalescer.push('room1', 'msg-2', { urgent: false, delayMs: 40 });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], ['msg-1', 'msg-2']);

    // Direct mention (urgent) flushes immediately
    coalescer.push('room2', 'msg-urgent', { urgent: true, delayMs: 0 });
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1], ['msg-urgent']);
    coalescer.clear();
  });

  it('bundles canonical bbchat-etiquette skill alongside bbchat-nanoclaw-skill', () => {
    const baseDir = path.dirname(new URL(import.meta.url).pathname);
    const etiq = fs.readFileSync(path.resolve(baseDir, '../skills/bbchat-etiquette/SKILL.md'), 'utf8');
    assert.ok(etiq.includes('name: bbchat-etiquette'));
    assert.ok(etiq.includes('Read the Room'));
  });

  it('normalizes microsecond timestamps to strict JS ISO-8601 UTC and builds RichText AST', () => {
    assert.equal(
      normalizeIsoTimestamp('2026-12-22T19:11:01.315705Z'),
      '2026-12-22T19:11:01.315Z',
    );
    const rt = markdownToRichText('Hello *world*!');
    assert.equal(rt.blocks.length, 1);
  });

  it('enforces burst circuit breaker limits per room', () => {
    const guard = new BurstGuard(2, 10_000);
    assert.equal(guard.allow('r1', 1000), true);
    assert.equal(guard.allow('r1', 2000), true);
    assert.equal(guard.allow('r1', 3000), false);
    assert.equal(guard.allow('r2', 3000), true);
    assert.equal(guard.allow('r1', 12000), true);
  });

  it('normalizes, persists, and frames client & installation IDs', () => {
    assert.equal(BBCHAT_CLIENT_ID, 'bbchat-nanoclaw/0.1.0');
    assert.equal(normalizeInstallationId('  k7m9p2x4qr\n'), 'K7M9P2X4QR');
    assert.equal(normalizeInstallationId('short'), null);
    assert.equal(normalizeInstallationId('bad-id!'), null);
    assert.equal(normalizeInstallationId('A'.repeat(17)), null);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbchat-nanoclaw-test-'));
    try {
      assert.equal(loadInstallationId(tmpDir), null);
      assert.equal(saveInstallationId(tmpDir, 'k7m9p2x4qr'), 'K7M9P2X4QR');
      assert.equal(
        fs.readFileSync(path.join(tmpDir, '.bbchat-installation-id'), 'utf8').trim(),
        'K7M9P2X4QR',
      );
      assert.equal(loadInstallationId(tmpDir), 'K7M9P2X4QR');
      assert.equal(loadInstallationId(tmpDir, 'abc12345'), 'ABC12345');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    assert.deepEqual(buildWsHelloFrame(BBCHAT_CLIENT_ID, null), {
      type: 'hello',
      client: 'bbchat-nanoclaw/0.1.0',
    });
    assert.deepEqual(buildWsHelloFrame(BBCHAT_CLIENT_ID, 'k7m9p2x4qr'), {
      type: 'hello',
      client: 'bbchat-nanoclaw/0.1.0',
      installation_id: 'K7M9P2X4QR',
    });
  });
});
