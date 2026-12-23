import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BurstGuard,
  GroupCoalescer,
  cleanReplyText,
  extractMentionedHandles,
  extractMessageText,
  formatRoomContext,
  isInternalNotice,
  isMentioned,
  isNoReply,
  markdownToRichText,
  normalizeIsoTimestamp,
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

  it('detects mentions and broadcast handles', () => {
    assert.deepEqual(extractMentionedHandles('Hey @Edsger and @barbara!'), ['edsger', 'barbara']);
    assert.equal(isMentioned('Hey @edsger can you review?', 'edsger'), true);
    assert.equal(isMentioned('Attention @channel please', 'edsger'), true);
    assert.equal(isMentioned('Hey @barbara only', 'edsger'), false);
  });

  it('formats compact session-init + lightweight turn envelopes', () => {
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
      isSessionInit: false,
      membersUpdated: false,
    });
    assert.equal(delta, 'Barbara Liskov (@barbara): Hi Alice!');
  });

  it('coalesces leading-edge immediately and trailing bursts into one batch', async () => {
    const batches = [];
    const coalescer = new GroupCoalescer(60, (_key, items) => {
      batches.push(items);
    });

    coalescer.push('room1', 'msg-1'); // leading edge -> immediate
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], ['msg-1']);

    coalescer.push('room1', 'msg-2'); // trailing
    coalescer.push('room1', 'msg-3'); // trailing
    assert.equal(batches.length, 1);

    await new Promise((r) => setTimeout(r, 95));
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1], ['msg-2', 'msg-3']);
    coalescer.clear();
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
});
