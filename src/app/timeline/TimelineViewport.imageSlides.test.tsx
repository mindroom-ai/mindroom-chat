// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import {
  createClient,
  MatrixEvent,
  RelationType,
  Room,
  type EventTimelineSet,
  type Thread,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { attachmentSendRows, expandAttachmentSendRows } from './attachmentSendRows';
import { useTimelineImageSlides } from './TimelineViewport';

it('reads relation-only edits for both a Classic thread-reply anchor and its folded photo', () => {
  const sender = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: sender });
  const room = new Room('!harbor:example.org', mx, sender);
  const photo = (body: string) => ({
    msgtype: 'm.image',
    body,
    url: `mxc://example.org/${body}`,
    info: { mimetype: 'image/png', w: 100, h: 100 },
  });
  const matrixEvent = (eventId: string, ts: number, content: Record<string, unknown>) =>
    new MatrixEvent({
      event_id: eventId,
      room_id: room.roomId,
      sender,
      type: 'm.room.message',
      origin_server_ts: ts,
      content,
    });
  const events = [0, 1].map((index) =>
    matrixEvent(`$photo${index}`, index, {
      ...photo(`old${index}.png`),
      'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
      'io.mindroom.submission': {
        id: 'send',
        version: 2,
        index,
        total: 2,
        role: 'attachment',
        more: index === 0,
      },
    })
  );
  const edits = new Map(
    events.map((event, index) => [
      event.getId(),
      matrixEvent(`$edit${index}`, index + 10, {
        'm.relates_to': { rel_type: 'm.replace', event_id: event.getId() },
        'm.new_content': photo(`edited${index}.png`),
      }),
    ])
  );
  const timelineSet = {
    relations: {
      getChildEventsForEvent: (id: string, type: RelationType) =>
        type === RelationType.Replace ? { getRelations: () => [edits.get(id)!] } : undefined,
    },
  } as unknown as EventTimelineSet;
  vi.spyOn(room, 'getThread').mockImplementation((id) =>
    id === '$thread' ? ({ timelineSet } as Thread) : null
  );
  const attachmentSends = attachmentSendRows({ room, rows: events });
  expect(attachmentSends.byAnchor.has('$photo0')).toBe(true);
  expect(attachmentSends.hiddenEventIds.has('$photo1')).toBe(true);
  const expandedEvents = expandAttachmentSendRows(events, attachmentSends);
  const { result, rerender } = renderHook(
    (forkPrefixEventIds: ReadonlySet<string>) =>
      useTimelineImageSlides({
        room,
        events: expandedEvents,
        timelineSetForRow: () => room.getUnfilteredTimelineSet(),
        isHiddenByPlugin: () => false,
        forkPrefixEventIds,
        attachmentSends,
        ignoredUsersSet: new Set(),
      }),
    { initialProps: new Set<string>() }
  );
  const slides = result.current.getSlides();
  expect(slides.map((slide) => [slide.body, slide.owner?.revisionId])).toEqual([
    ['edited0.png', '$edit0'],
    ['edited1.png', '$edit1'],
  ]);
  // If the row uses a fork-prefix set, it wins over the grouped member's thread lookup.
  rerender(new Set(['$photo0']));
  expect(result.current.getSlides().map((slide) => slide.body)).toEqual([
    'old0.png',
    'edited1.png',
  ]);
});
