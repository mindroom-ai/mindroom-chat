import { EventStatus, MatrixEvent, type Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { createRoomSubmissionCaptionLookup } from '../event-store/threads/submissionGroups';
import { SUBMISSION_CONTENT_KEY } from '../matrix/protocol/submission';
import { sentBefore } from './roomTimelineClassicRows';
import {
  editableSubmissionCaptions,
  planSubmissionMessageGroups,
  projectSubmissionEvidence,
} from './submissionMessageGroups';

const event = (id: string, msgtype: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:test',
    sender: '@sender:test',
    type: 'm.room.message',
    content: { msgtype, [SUBMISSION_CONTENT_KEY]: { id: 'one-send', more: msgtype !== 'm.text' } },
  });
const file = event('$file', 'm.file');
const image = event('$image', 'm.image');
const caption = event('$caption', 'm.text');
const events = [file, image, caption];
const pasteAttachments = { byCaption: new Map(), hiddenEventIds: new Set<string>() };

it('never folds under an unavailable or off-window anchor', () => {
  expect(
    planSubmissionMessageGroups({
      events,
      windowEvents: [image, caption],
      pasteAttachments,
      unavailable: () => false,
    }).hiddenEventIds.size
  ).toBe(0);
  expect(
    planSubmissionMessageGroups({ events, pasteAttachments, unavailable: (e) => e === file })
      .hiddenEventIds.size
  ).toBe(0);
});

it('inserts a detached Classic upload between placed files without moving them', () => {
  const part = (source: MatrixEvent, ts: number, rootId?: string) =>
    new MatrixEvent({
      ...source.event,
      origin_server_ts: ts,
      content: {
        ...source.getContent(),
        ...(rootId ? { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } } : {}),
      },
    });
  const root = part(file, 30);
  const middle = part(image, 40, '$file');
  const last = part(event('$last', 'm.image'), 50, '$file');
  const earlyClock = part(event('$early-clock', 'm.file'), 20, '$file');
  const plan = planSubmissionMessageGroups({
    ...projectSubmissionEvidence(
      [root, last, earlyClock],
      [middle, part(last, 25, '$file')],
      sentBefore
    ),
    pasteAttachments,
    unavailable: () => false,
  });
  expect(plan.byAnchor.get('$file')?.attachments).toEqual([root, middle, last, earlyClock]);
});

it('keeps a failed local caption off the confirmed file until it has a server ID', () => {
  const unsent = new MatrixEvent({ ...caption.event, event_id: '~caption' });
  unsent.setStatus(EventStatus.NOT_SENT);
  const plan = () =>
    planSubmissionMessageGroups({
      events: [file, unsent],
      pasteAttachments,
      unavailable: () => false,
    });
  expect(plan().hiddenEventIds.size).toBe(0);
  unsent.replaceLocalEventId('$confirmed');
  unsent.setStatus(null);
  expect(plan().byAnchor.get('$file')?.caption).toBe(unsent);
});

it('keeps a paste hidden by the paste plan in the caption without a duplicate preview', () => {
  const plan = planSubmissionMessageGroups({
    events,
    pasteAttachments: {
      byCaption: new Map([
        [
          '$caption',
          new Map([
            [
              'paste',
              {
                event: file,
                attachment: {
                  id: 'paste',
                  fileName: 'paste.txt',
                  mxcUri: 'mxc://test/paste',
                  mimeType: 'text/plain',
                },
              },
            ],
          ]),
        ],
      ]),
      hiddenEventIds: new Set(['$file']),
    },
    unavailable: () => false,
  });
  expect(plan.anchorByMember.get('$caption')).toBe('$file');
  expect(plan.hiddenEventIds).toEqual(new Set(['$image', '$caption']));
  expect(plan.byAnchor.get('$file')?.inlineFileIds).toEqual(new Set(['$file']));
});

it('keeps would-be folded captions and files with their own threads on standalone rows', () => {
  for (const owner of [image, caption]) {
    const plan = planSubmissionMessageGroups({
      events,
      pasteAttachments,
      unavailable: () => false,
      ownsThread: (event) => event === owner,
    });
    expect(plan.hiddenEventIds.has(owner.getId()!)).toBe(false);
    expect(plan.byAnchor.get('$file')?.members).toEqual(events.filter((event) => event !== owner));
  }
});

it('keeps a parent prefix group displayed without offering its caption for Arrow Up', () => {
  const forkPrefixEventIds = new Set(events.map((event) => event.getId()!));
  const plan = planSubmissionMessageGroups({
    events,
    pasteAttachments,
    segment: (event) => forkPrefixEventIds.has(event.getId()!),
    unavailable: () => false,
  });
  expect(plan.byAnchor.get('$file')?.caption).toBe(caption);
  expect(editableSubmissionCaptions(plan)).toEqual([caption]);
  expect(editableSubmissionCaptions(plan, forkPrefixEventIds)).toEqual([]);
});

it('uses the whole placed root segment without taking members of another thread', () => {
  const reply = new MatrixEvent({
    ...image.event,
    content: {
      ...image.getContent(),
      'm.relates_to': { rel_type: 'm.thread', event_id: file.getId() },
    },
  });
  const threadEvents = [file, reply];
  const plan = (rows: MatrixEvent[] | undefined, ownCaption = false) => {
    const roomSet = {
      getTimelineForEvent: (id: string) =>
        id === file.getId() && rows ? { getEvents: () => rows } : undefined,
      getLiveTimeline: () => ({ getEvents: () => [caption] }),
    };
    const room = {
      roomId: file.getRoomId(),
      getUnfilteredTimelineSet: () => roomSet,
      getThread: (id: string) => (ownCaption && id === caption.getId() ? { length: 1 } : undefined),
    } as unknown as Room;
    const companion = createRoomSubmissionCaptionLookup(room)(file);
    return planSubmissionMessageGroups({
      ...projectSubmissionEvidence(threadEvents, companion ? [companion] : []),
      windowEvents: threadEvents,
      pasteAttachments,
      unavailable: () => false,
    }).byAnchor.get(file.getId()!);
  };
  expect(plan([caption, file])?.members).toEqual([file, reply, caption]);
  expect(plan([caption, file], true)?.members).toEqual(threadEvents);
  expect(plan([caption, image, file])?.members).toEqual(threadEvents);
  const laterRoomMessages = Array.from(
    { length: 100 },
    (_, i) => new MatrixEvent({ event_id: `$other-${i}` })
  );
  expect(plan([caption, file, ...laterRoomMessages])?.members).toEqual([file, reply, caption]);
  expect(plan(undefined)?.members).toEqual(threadEvents);
  expect(threadEvents).toEqual([file, reply]);
});
