import { describe, expect, it } from 'vitest';
import { ClientEvent, createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { keepSyncedEdits } from '../client/syncedEdits';
import { getEditedEvent, getLatestMessageContent } from '../room';
import type { Relations } from 'matrix-js-sdk/lib/models/relations';
import {
  STOP_REACTION_KEYS,
  getRenderableAnnotationsByKey,
  isAgentStopButton,
  isStopReactionCommand,
  isStaleStopReactionKey,
} from './stopReaction';

const makeTargetEvent = (content: Record<string, unknown>): MatrixEvent =>
  new MatrixEvent({ sender: '@agent:mindroom.chat', type: 'm.room.message', content });

const makeReactionEvent = (): MatrixEvent =>
  ({
    getSender: () => '@agent:mindroom.chat',
    getRelation: () => ({ rel_type: 'm.annotation' }),
    isRedacted: () => false,
  }) as MatrixEvent;

const makeRelations = (keys: string[]): Relations =>
  ({
    getSortedAnnotationsByKey: () => keys.map((key) => [key, new Set([makeReactionEvent()])]),
  }) as unknown as Relations;

describe('isStaleStopReactionKey', () => {
  it.each(['🛑', '⏹️', '⏹'])('hides the %s stop chip when stream_status is terminal', (key) => {
    const target = makeTargetEvent({ 'io.mindroom.stream_status': 'completed' });
    expect(isStaleStopReactionKey(key, target)).toBe(true);
  });

  it.each(['completed', 'cancelled', 'interrupted', 'error'])(
    'treats backend terminal status %s as stale',
    (status) => {
      const target = makeTargetEvent({ 'io.mindroom.stream_status': status });
      expect(isStaleStopReactionKey('🛑', target)).toBe(true);
    }
  );

  it('prefers m.new_content status over a stale top-level status', () => {
    const target = makeTargetEvent({
      'io.mindroom.stream_status': 'streaming',
      'm.new_content': { 'io.mindroom.stream_status': 'completed' },
    });
    expect(isStaleStopReactionKey('🛑', target)).toBe(true);
  });

  it('hides the stop chip when ai_run metadata proves a terminal run', () => {
    const target = makeTargetEvent({
      'io.mindroom.ai_run': { version: 1, status: 'completed' },
    });
    expect(isStaleStopReactionKey('🛑', target)).toBe(true);
  });

  it.each([
    ['streaming', 'none', 'live'],
    ['approval_pending', 'none', 'paused'],
    ['completed', 'none', 'ended'],
    ['streaming', 'prior', 'live'],
    ['streaming', 'later', 'ended'],
    ['running', 'tie-before', 'live'],
    ['approval_pending', 'tie-after', 'ended'],
  ] as const)('reads a corrected %s checkpoint with %s finish', async (status, finish, phase) => {
    const live = phase === 'live';
    const stale = phase === 'ended';
    const roomId = '!room:example.org';
    const sender = '@agent:mindroom.chat';
    const mx = createClient({ baseUrl: 'https://example.org', userId: sender });
    const room = new Room(roomId, mx, sender, { timelineSupport: true });
    mx.store.storeRoom(room);
    const raw = { room_id: roomId, sender, type: 'm.room.message' };
    const reply = new MatrixEvent({
      ...raw,
      event_id: '$reply',
      origin_server_ts: 1,
      content: { msgtype: 'm.text', body: 'Thinking...', 'io.mindroom.stream_status': 'pending' },
    });
    await room.addLiveEvents([reply], { addToState: false });
    const timeline = room.getUnfilteredTimelineSet();
    const replace = async (id: string, ts: number, status?: string, extra = {}) => {
      const edit = new MatrixEvent({
        ...raw,
        event_id: id,
        origin_server_ts: ts,
        content: {
          'm.new_content': {
            msgtype: 'm.text',
            body: id,
            ...extra,
            ...(status && { 'io.mindroom.stream_status': status }),
          },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        },
      });
      await room.relations.aggregateChildEvent(edit, timeline, reply);
      expect(reply.replacingEvent()).toBe(edit);
      return edit;
    };
    const display = () => {
      const edit = getEditedEvent('$reply', reply, timeline);
      return { content: getLatestMessageContent(reply, edit), edit };
    };
    const stop = keepSyncedEdits(mx);
    try {
      const finishId = finish === 'tie-before' ? '$a-finish' : '$z-finish';
      const addFinish = async (ts: number) => {
        mx.emit(ClientEvent.Event, await replace(finishId, ts, 'completed'));
      };
      if (finish === 'prior' || finish === 'tie-before')
        await addFinish(finish === 'prior' ? 2 : 3);
      const run = { version: 1, status: 'running' };
      const checkpoint = await replace(
        '$checkpoint',
        3,
        status === 'running' ? undefined : status,
        {
          'io.mindroom.tool_trace': { synthetic: true },
          ...(status === 'running' && { 'io.mindroom.ai_run': run }),
        }
      );
      if (finish === 'later' || finish === 'tie-after') await addFinish(finish === 'later' ? 4 : 3);
      await replace('$correction', 5);
      if (finish !== 'none' && finish !== 'prior') {
        await room.addLiveEvents(
          [
            new MatrixEvent({
              ...raw,
              event_id: '$redaction',
              origin_server_ts: 6,
              type: 'm.room.redaction',
              redacts: finishId,
              content: { redacts: finishId },
            }),
          ],
          { addToState: false }
        );
        expect(room.redactedBundledEdits.has(finishId)).toBe(true);
      }
      expect(reply.getContent()).not.toHaveProperty(['io.mindroom.stream_status']);
      const view = display();
      if (status === 'running') expect(view.content).toHaveProperty(['io.mindroom.ai_run'], run);
      else expect(view.content).toHaveProperty(['io.mindroom.stream_status'], status);
      expect(isStaleStopReactionKey('🛑', reply, view.edit)).toBe(stale);
      expect(isStopReactionCommand('🛑', reply, view.edit)).toBe(live);
      expect(isAgentStopButton('🛑', [makeReactionEvent()], reply, view.edit)).toBe(live);
      expect(
        getRenderableAnnotationsByKey(makeRelations(['🛑', '👍']), reply, view.edit).map(
          ([key]) => key
        )
      ).toEqual(stale ? ['👍'] : ['🛑', '👍']);

      checkpoint.makeRedacted(
        new MatrixEvent({ ...raw, type: 'm.room.redaction', redacts: '$checkpoint' }),
        room,
        false
      );
      const withdrawn = display();
      expect(withdrawn.content['io.mindroom.stream_status']).toBe(
        finish === 'prior' ? 'completed' : undefined
      );
      expect(isStopReactionCommand('🛑', reply, withdrawn.edit)).toBe(false);
      expect(isStaleStopReactionKey('🛑', reply, withdrawn.edit)).toBe(finish !== 'none');

      // An own newer revision stays authoritative while a row still shows the correction.
      await replace('$newest', 7, live ? 'completed' : 'streaming');
      expect(isStopReactionCommand('🛑', reply, view.edit)).toBe(!live);
    } finally {
      stop();
    }
  });

  it('keeps the stop chip while the stream is active', () => {
    for (const status of ['pending', 'streaming']) {
      const target = makeTargetEvent({ 'io.mindroom.stream_status': status });
      expect(isStaleStopReactionKey('🛑', target)).toBe(false);
    }
  });

  it('keeps a stop-key reaction on messages without stream metadata', () => {
    expect(isStaleStopReactionKey('🛑', makeTargetEvent({ body: 'hello' }))).toBe(false);
  });

  it('keeps the stop chip when the target event is unavailable', () => {
    expect(isStaleStopReactionKey('🛑', undefined)).toBe(false);
  });

  it('never hides non-stop keys, even on terminal messages', () => {
    const target = makeTargetEvent({ 'io.mindroom.stream_status': 'completed' });
    expect(isStaleStopReactionKey('👍', target)).toBe(false);
  });

  it('covers the current and legacy backend stop keys', () => {
    expect(STOP_REACTION_KEYS.has('🛑')).toBe(true);
    expect(STOP_REACTION_KEYS.has('⏹️')).toBe(true);
  });
});

describe('getRenderableAnnotationsByKey', () => {
  it('filters only the stale stop key from a mixed reaction set', () => {
    const target = makeTargetEvent({ 'io.mindroom.stream_status': 'completed' });
    const entries = getRenderableAnnotationsByKey(makeRelations(['👍', '🛑']), target);
    expect(entries.map(([key]) => key)).toEqual(['👍']);
  });

  it('keeps all keys when the target has no terminal metadata', () => {
    const entries = getRenderableAnnotationsByKey(
      makeRelations(['👍', '🛑']),
      makeTargetEvent({ 'io.mindroom.stream_status': 'streaming' })
    );
    expect(entries.map(([key]) => key)).toEqual(['👍', '🛑']);
  });
});

describe('isAgentStopButton', () => {
  const reaction = (sender: string) => ({ getSender: () => sender }) as MatrixEvent;
  const streaming = makeTargetEvent({ 'io.mindroom.stream_status': 'streaming' });

  it("is the agent's stop reaction on its streaming reply", () => {
    expect(isAgentStopButton('🛑', [reaction('@agent:mindroom.chat')], streaming)).toBe(true);
  });

  it.each([
    ['a person reacted', '🛑', '@bas:mindroom.chat', streaming],
    ['another key', '⏹️', '@agent:mindroom.chat', streaming],
    ['a message without stream metadata', '🛑', '@agent:mindroom.chat', makeTargetEvent({})],
    ['a missing target', '🛑', '@agent:mindroom.chat', undefined],
  ])('is a plain reaction for %s', (_, key, sender, target) => {
    expect(isAgentStopButton(key, [reaction(sender)], target)).toBe(false);
  });
});
