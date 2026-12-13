import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { describe, expect, it, vi } from 'vitest';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { attachmentSendRows } from './attachmentSendRows';
import {
  deriveTimelineMinimapItems,
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapSlotCount,
  resolveTimelineMinimapSlotIndex,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MAX_SLOTS,
  TimelineMinimapEvent,
} from './timelineMinimapViewModel';
import {
  hasMindroomAgentMessageMetadata,
  isMindroomAgentUserId,
} from '../matrix/protocol/agentIdentity';

trustAgentsOfViewer('@viewer:server');

const makeEvent = (input: {
  id?: string;
  type?: string;
  sender?: string;
  content?: Record<string, unknown>;
  redacted?: boolean;
}): TimelineMinimapEvent => ({
  getId: () => input.id,
  getType: () => input.type ?? 'm.room.message',
  getSender: () => input.sender,
  getContent: () => input.content ?? {},
  isRedacted: () => input.redacted ?? false,
});

const userMessage = (id: string, body: string): TimelineMinimapEvent =>
  makeEvent({ id, sender: '@bas:server', content: { msgtype: 'm.text', body } });

const agentMessage = (id: string, body: string): TimelineMinimapEvent =>
  makeEvent({ id, sender: '@mindroom_assistant:server', content: { msgtype: 'm.text', body } });

describe('minimap geometry', () => {
  it('caps rail height at the slot cap and max height css', () => {
    expect(resolveTimelineMinimapHeightStyle(5)).toBe('min(32px, calc(100vh - 18rem))');
    expect(resolveTimelineMinimapHeightStyle(1)).toBe('min(1px, calc(100vh - 18rem))');
    expect(resolveTimelineMinimapHeightStyle(TIMELINE_MINIMAP_MAX_SLOTS)).toBe(
      'min(344px, calc(100vh - 18rem))'
    );
    expect(resolveTimelineMinimapHeightStyle(200)).toBe('min(344px, calc(100vh - 18rem))');
    expect(resolveTimelineMinimapHeightStyle(2400)).toBe('min(344px, calc(100vh - 18rem))');
  });

  it('caps rendered slot count at TIMELINE_MINIMAP_MAX_SLOTS', () => {
    expect(resolveTimelineMinimapSlotCount(-3)).toBe(0);
    expect(resolveTimelineMinimapSlotCount(0)).toBe(0);
    expect(resolveTimelineMinimapSlotCount(12)).toBe(12);
    expect(resolveTimelineMinimapSlotCount(TIMELINE_MINIMAP_MAX_SLOTS)).toBe(
      TIMELINE_MINIMAP_MAX_SLOTS
    );
    expect(resolveTimelineMinimapSlotCount(200)).toBe(TIMELINE_MINIMAP_MAX_SLOTS);
  });

  it('maps item indices 1:1 below the cap and proportionally above it', () => {
    expect(resolveTimelineMinimapSlotIndex(0, 0, 0)).toBe(0);
    expect(resolveTimelineMinimapSlotIndex(0, 1, 1)).toBe(0);
    expect(resolveTimelineMinimapSlotIndex(5, 10, 1)).toBe(0);

    expect(resolveTimelineMinimapSlotIndex(-2, 10, 10)).toBe(0);
    expect(resolveTimelineMinimapSlotIndex(0, 10, 10)).toBe(0);
    expect(resolveTimelineMinimapSlotIndex(4, 10, 10)).toBe(4);
    expect(resolveTimelineMinimapSlotIndex(9, 10, 10)).toBe(9);
    expect(resolveTimelineMinimapSlotIndex(15, 10, 10)).toBe(9);

    const itemCount = 200;
    const slotCount = TIMELINE_MINIMAP_MAX_SLOTS;
    expect(resolveTimelineMinimapSlotIndex(-5, itemCount, slotCount)).toBe(0);
    expect(resolveTimelineMinimapSlotIndex(0, itemCount, slotCount)).toBe(0);
    expect(resolveTimelineMinimapSlotIndex(1, TIMELINE_MINIMAP_MAX_SLOTS + 1, slotCount)).toBe(1);
    expect(resolveTimelineMinimapSlotIndex(100, itemCount, slotCount)).toBe(22);
    expect(resolveTimelineMinimapSlotIndex(itemCount - 1, itemCount, slotCount)).toBe(
      slotCount - 1
    );
    expect(resolveTimelineMinimapSlotIndex(500, itemCount, slotCount)).toBe(slotCount - 1);

    const seenSlots = new Set<number>();
    let previousSlot = 0;
    for (let index = 0; index < itemCount; index += 1) {
      const slot = resolveTimelineMinimapSlotIndex(index, itemCount, slotCount);
      expect(slot).toBeGreaterThanOrEqual(previousSlot);
      expect(slot).toBeLessThan(slotCount);
      seenSlots.add(slot);
      previousSlot = slot;
    }
    expect(seenSlots.size).toBe(slotCount);
  });

  it('activates the exact stripe when hovering every stripe center at 45 turns', () => {
    const itemCount = TIMELINE_MINIMAP_MAX_SLOTS + 1;
    const slotCount = TIMELINE_MINIMAP_MAX_SLOTS;
    const railTop = 100;
    const railHeight = 344;

    for (let slotIndex = 0; slotIndex < slotCount; slotIndex += 1) {
      const topPercent = resolveTimelineMinimapTopPercent(slotIndex, slotCount);
      const itemIndex = resolveTimelineMinimapIndexFromPointer({
        itemCount,
        railTop,
        railHeight,
        pointerY: railTop + (topPercent / 100) * railHeight,
      });
      expect(itemIndex).not.toBeNull();
      expect(resolveTimelineMinimapSlotIndex(itemIndex!, itemCount, slotCount)).toBe(slotIndex);
    }
  });

  it('spreads stripes evenly across the rail', () => {
    expect(resolveTimelineMinimapTopPercent(0, 5)).toBe(0);
    expect(resolveTimelineMinimapTopPercent(2, 5)).toBe(50);
    expect(resolveTimelineMinimapTopPercent(4, 5)).toBe(100);
    expect(resolveTimelineMinimapTopPercent(9, 5)).toBe(100);
    expect(resolveTimelineMinimapTopPercent(0, 1)).toBe(0);
  });

  it('resolves the nearest stripe from a pointer position', () => {
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 5,
        railTop: 100,
        railHeight: 100,
        pointerY: 100,
      })
    ).toBe(0);
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 5,
        railTop: 100,
        railHeight: 100,
        pointerY: 200,
      })
    ).toBe(4);
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 5,
        railTop: 100,
        railHeight: 100,
        pointerY: 155,
      })
    ).toBe(2);
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 5,
        railTop: 100,
        railHeight: 100,
        pointerY: 0,
      })
    ).toBe(0);
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 1,
        railTop: 100,
        railHeight: 100,
        pointerY: 150,
      })
    ).toBe(0);
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 0,
        railTop: 100,
        railHeight: 100,
        pointerY: 150,
      })
    ).toBeNull();
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 5,
        railTop: 100,
        railHeight: 0,
        pointerY: 150,
      })
    ).toBeNull();
  });
});

describe('agent identity', () => {
  it('detects agent senders by the platform username prefix', () => {
    expect(isMindroomAgentUserId('@mindroom_researcher:server')).toBe(true);
    expect(isMindroomAgentUserId('@MindRoom_researcher_ns:server')).toBe(true);
    expect(isMindroomAgentUserId('@bas:server')).toBe(false);
    expect(isMindroomAgentUserId('@mindroomy:server')).toBe(false);
    expect(isMindroomAgentUserId(undefined)).toBe(false);
  });

  it('detects agent messages by io.mindroom content metadata', () => {
    expect(hasMindroomAgentMessageMetadata({ 'io.mindroom.ai_run': { version: 1 } })).toBe(true);
    expect(hasMindroomAgentMessageMetadata({ 'io.mindroom.stream_status': 'active' })).toBe(true);
    expect(
      hasMindroomAgentMessageMetadata({
        'm.new_content': { 'io.mindroom.tool_trace': { steps: [] } },
      })
    ).toBe(true);
    expect(hasMindroomAgentMessageMetadata({ msgtype: 'm.text', body: 'hi' })).toBe(false);
    expect(hasMindroomAgentMessageMetadata(undefined)).toBe(false);
  });
});

describe('deriveTimelineMinimapItems', () => {
  it('uses the caption preview at the attachment anchor only while the send is grouped', () => {
    const part = (index: number, content: Record<string, unknown>) =>
      new MatrixEvent({
        event_id: `$part${index}`,
        room_id: '!room:example.org',
        sender: '@sender:example.org',
        type: 'm.room.message',
        content: {
          ...content,
          'io.mindroom.submission': {
            id: 'send',
            version: 2,
            index,
            total: 2,
            more: index === 0,
            role: index === 0 ? 'attachment' : 'caption',
          },
        },
      });
    const anchor = part(0, {
      msgtype: 'm.file',
      body: 'report.txt',
      url: 'mxc://example.org/file',
    });
    const caption = part(1, { msgtype: 'm.text', body: 'The report is ready' });
    const rows = [anchor, caption];
    const room = new Room(
      '!room:example.org',
      createClient({ baseUrl: 'https://example.org' }),
      '@viewer:example.org'
    );
    const events = [anchor, agentMessage('$answer', 'Thanks'), caption];
    expect(
      deriveTimelineMinimapItems(events, undefined, attachmentSendRows({ room, rows }))
    ).toEqual([{ id: '$part0', userText: 'The report is ready', agentText: 'Thanks' }]);
    const separateRows = attachmentSendRows({ room, rows, keepIds: new Set([caption.getId()!]) });
    expect(deriveTimelineMinimapItems(events, undefined, separateRows)).toEqual([
      { id: '$part0', userText: 'report.txt', agentText: 'Thanks' },
      { id: '$part1', userText: 'The report is ready', agentText: null },
    ]);
  });

  it('creates one stripe per non-agent message with the final agent reply preview', () => {
    const items = deriveTimelineMinimapItems([
      userMessage('$u1', 'first question'),
      agentMessage('$a1', 'thinking...'),
      agentMessage('$a2', 'final answer one'),
      userMessage('$u2', 'second   question\nwith newline'),
      agentMessage('$a3', 'final answer two'),
    ]);

    expect(items).toEqual([
      { id: '$u1', userText: 'first question', agentText: 'final answer one' },
      { id: '$u2', userText: 'second question with newline', agentText: 'final answer two' },
    ]);
  });

  it('does not treat metadata from a human sender as agent identity', () => {
    const items = deriveTimelineMinimapItems([
      userMessage('$u1', 'question'),
      makeEvent({
        id: '$a1',
        sender: '@bridge:server',
        content: { msgtype: 'm.text', body: 'answer', 'io.mindroom.ai_run': { version: 1 } },
      }),
    ]);

    expect(items).toEqual([
      { id: '$u1', userText: 'question', agentText: null },
      { id: '$a1', userText: 'answer', agentText: null },
    ]);
  });

  it('keeps the last non-empty agent preview when trailing agent events have no text', () => {
    const items = deriveTimelineMinimapItems([
      userMessage('$u1', 'question'),
      agentMessage('$a1', 'the answer'),
      agentMessage('$a2', ''),
    ]);

    expect(items).toEqual([{ id: '$u1', userText: 'question', agentText: 'the answer' }]);
  });

  it('scans backwards per turn without reading intermediate agent content', () => {
    const skippedGetContent = vi.fn(() => ({ msgtype: 'm.text', body: 'intermediate reply' }));
    const intermediate: TimelineMinimapEvent = {
      getId: () => '$a1',
      getType: () => 'm.room.message',
      getSender: () => '@mindroom_assistant:server',
      getContent: skippedGetContent,
    };

    const items = deriveTimelineMinimapItems([
      userMessage('$u1', 'question'),
      intermediate,
      agentMessage('$a2', 'final reply'),
    ]);

    expect(items).toEqual([{ id: '$u1', userText: 'question', agentText: 'final reply' }]);
    expect(skippedGetContent).not.toHaveBeenCalled();
  });

  it('does not pair an agent reply across a redacted question', () => {
    const items = deriveTimelineMinimapItems([
      userMessage('$u1', 'first question'),
      agentMessage('$a1', 'answer one'),
      makeEvent({
        id: '$u2',
        sender: '@bas:server',
        content: {},
        redacted: true,
      }),
      agentMessage('$a2', 'answer two'),
    ]);

    expect(items).toEqual([{ id: '$u1', userText: 'first question', agentText: 'answer one' }]);
  });

  it('still pairs across redacted agent messages', () => {
    const items = deriveTimelineMinimapItems([
      userMessage('$u1', 'question'),
      makeEvent({
        id: '$a1',
        sender: '@mindroom_assistant:server',
        content: {},
        redacted: true,
      }),
      agentMessage('$a2', 'the answer'),
    ]);

    expect(items).toEqual([{ id: '$u1', userText: 'question', agentText: 'the answer' }]);
  });

  it('ignores non-message events, redacted messages, and events without ids', () => {
    const items = deriveTimelineMinimapItems([
      makeEvent({ id: '$m1', type: 'm.room.member', sender: '@bas:server' }),
      userMessage('$u1', 'question'),
      makeEvent({
        id: '$r1',
        sender: '@bas:server',
        content: { msgtype: 'm.text', body: 'redacted' },
        redacted: true,
      }),
      makeEvent({ sender: '@bas:server', content: { msgtype: 'm.text', body: 'no id' } }),
      makeEvent({
        id: '$img',
        sender: '@bas:server',
        content: { msgtype: 'm.image', body: 'photo.png' },
      }),
    ]);

    expect(items).toEqual([
      { id: '$u1', userText: 'question', agentText: null },
      { id: '$img', userText: 'photo.png', agentText: null },
    ]);
  });
});
