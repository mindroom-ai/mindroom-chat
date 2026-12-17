import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { describe, expect, it, vi } from 'vitest';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { attachmentSendRows, EMPTY_ATTACHMENT_SEND_ROWS } from './attachmentSendRows';
import {
  deriveTimelineMinimapItems,
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapSlotCount,
  resolveTimelineMinimapSlotIndex,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MAX_SLOTS,
} from './timelineMinimapViewModel';
import {
  hasMindroomAgentMessageMetadata,
  isMindroomAgentUserId,
} from '../matrix/protocol/agentIdentity';

trustAgentsOfViewer('@viewer:server');

const ROOM = '!room:server';
const VIEWER = '@viewer:server';
const room = new Room(ROOM, createClient({ baseUrl: 'https://example.org' }), VIEWER);
const makeEvent = (input: {
  id?: string;
  type?: string;
  sender?: string;
  content?: Record<string, unknown>;
}) =>
  new MatrixEvent({
    event_id: input.id,
    room_id: ROOM,
    type: input.type ?? 'm.room.message',
    sender: input.sender ?? VIEWER,
    content: input.content ?? {},
  });

const userMessage = (id: string, body: string) =>
  makeEvent({ id, content: { msgtype: 'm.text', body } });

const agentMessage = (id: string, body: string) =>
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
  it('uses the actual grouped caption at the root anchor, without creating a second tick', () => {
    const part = (index: number, content: Record<string, unknown>) =>
      makeEvent({
        id: `$part${index}`,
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
      url: 'mxc://server/file',
    });
    const caption = part(1, {
      msgtype: 'm.text',
      body: 'The report is ready',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>The <em>report</em> is ready</p>',
    });
    const rows = [anchor, caption];
    const events = [anchor, agentMessage('$answer', 'Thanks'), caption];
    const visible = () => false;
    const grouped = attachmentSendRows({ room, rows });
    expect(deriveTimelineMinimapItems(events, grouped, visible)).toEqual([
      { id: '$part0', bodyEvent: caption },
    ]);
    const separateRows = attachmentSendRows({ room, rows, keepIds: new Set([caption.getId()!]) });
    expect(deriveTimelineMinimapItems(events, separateRows, visible)).toEqual([
      { id: '$part0', bodyEvent: anchor },
      { id: '$part1', bodyEvent: caption },
    ]);
  });

  it('keeps visible human rows in order and never reads answer bodies', () => {
    const first = userMessage('$root', 'First question');
    const followup = makeEvent({
      id: '$followup',
      sender: '@bridge:server',
      content: { msgtype: 'm.text', body: 'Follow-up', 'io.mindroom.ai_run': { version: 1 } },
    });
    const ignored = makeEvent({ id: '$ignored', sender: '@ignored:server' });
    const hidden = userMessage('$hidden', 'Hidden by the timeline');
    const redacted = userMessage('$redacted', 'Removed');
    redacted.makeRedacted(makeEvent({ id: '$redaction', type: 'm.room.redaction' }), room);
    const answer = agentMessage('$answer', 'Answer');
    const readAnswer = vi.spyOn(answer, 'getContent');
    const readQuestion = vi.spyOn(first, 'getContent');
    expect(
      deriveTimelineMinimapItems(
        [
          first,
          answer,
          ignored,
          hidden,
          redacted,
          makeEvent({}),
          makeEvent({ id: '$member', type: 'm.room.member' }),
          followup,
        ],
        EMPTY_ATTACHMENT_SEND_ROWS,
        (event) => event.getSender() === '@ignored:server' || event === hidden
      )
    ).toEqual([
      { id: '$root', bodyEvent: first },
      { id: '$followup', bodyEvent: followup },
    ]);
    expect(readAnswer).not.toHaveBeenCalled();
    expect(readQuestion).not.toHaveBeenCalled();
  });
});
