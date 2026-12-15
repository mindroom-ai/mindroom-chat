import { createRef, type ComponentProps, type ReactNode } from 'react';
import {
  createClient,
  EventType,
  MatrixEvent,
  Room,
  RoomStateEvent,
  type EventTimelineSet,
} from 'matrix-js-sdk';
import { createEditor } from 'slate';
import { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create, makeEvent, makeRoom } from '../test-utils/RoomTimeline.test.shared';
import type { Message } from '../../messages/Message';
import { MessageLayout } from '../../preferences/settings';
import type { TimelineMessageRow } from './types';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import { NO_VOICE_TRANSCRIPTS } from '../../messages/voiceTranscripts';
import { NO_MODEL_CHANGES } from '../../messages/modelChanges';

const ME = '@alice:example.org';
const OTHER = '@bob:example.org';

const permissionState = vi.hoisted(() => ({
  powerLevels: {},
  creators: new Set<string>(),
}));

// The shared timeline fixtures grant every permission. This suite checks the real rules.
vi.doUnmock('../../matrix/hooks/useRoomPermissions');
vi.doUnmock('../../matrix/hooks/useStateEvent');
vi.doMock('../../matrix/hooks/usePowerLevels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/usePowerLevels')>()),
  usePowerLevelsContext: () => permissionState.powerLevels,
}));
vi.doMock('../../matrix/hooks/useRoomCreators', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/useRoomCreators')>()),
  useRoomCreators: () => permissionState.creators,
}));

const rowFor = (event: MatrixEvent, index: number): TimelineMessageRow => ({
  eventId: event.getId()!,
  event,
  index,
  timelineSet: {} as EventTimelineSet,
  collapse: false,
  highlighted: false,
});

const emptyData = () => ({
  threadRecordMap: new Map(),
  handleOpenReply: vi.fn(),
  approvalTimeline: {
    hiddenEventIds: new Set<string>(),
    historyByResponseId: new Map(),
    fallbackGroupsByEventId: new Map(),
  },
  threadSummaryTimeline: {
    hiddenEventIds: new Set<string>(),
    markersByEventId: new Map(),
  },
  secretRequestTimeline: { hiddenEventIds: new Set<string>() },
  voiceTranscripts: NO_VOICE_TRANSCRIPTS,
  modelChanges: NO_MODEL_CHANGES,
});

const mountMessages = async (events: MatrixEvent[], room: Room, initialThreadId?: string) => {
  const { useTimelineMessageFeature } = await import('./useTimelineMessageFeature');
  const editor = createEditor();
  const scrollRef = createRef<HTMLDivElement>();
  const data = emptyData() as never;
  const rows = events.map(rowFor);
  let startLinkedDialog: ReactNode;
  function Harness({ threadId }: { threadId?: string }) {
    const feature = useTimelineMessageFeature({
      room,
      threadId,
      editor,
      scrollRef,
      showThreadRepliesInRoom: false,
      messageLayout: MessageLayout.Compact,
      messageSpacing: '400',
      hideActivity: false,
    });
    startLinkedDialog = feature.startLinkedDialog;
    return feature.wrapExpansion(<>{rows.map((row) => feature.renderEvent(row, data))}</>);
  }
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(<Harness threadId={initialThreadId} />);
  });
  return {
    renderer,
    startLinkedDialog: () => startLinkedDialog,
    showThread: (threadId: string) => act(() => renderer.update(<Harness threadId={threadId} />)),
  };
};

/** The `canDelete` and `canPinEvent` props each message received. */
const renderPermissions = async (events: MatrixEvent[]) => {
  const { renderer } = await mountMessages(events, makeRoom({ liveEvents: [] }) as unknown as Room);
  return Object.fromEntries(
    events.map((event) => {
      const { props } = renderer.root.findByProps({ 'data-message-id': event.getId() });
      return [event.getId(), { canDelete: props.canDelete, canPinEvent: props.canPinEvent }];
    })
  );
};

const message = (id: string, opts: { sender?: string; isRedacted?: boolean } = {}) =>
  makeEvent(id, {
    sender: opts.sender ?? ME,
    isRedacted: opts.isRedacted,
  }) as unknown as MatrixEvent;

importBeforeTests(() => import('./useTimelineMessageFeature'));

describe('timeline message permissions', () => {
  beforeEach(() => {
    permissionState.powerLevels = {};
    permissionState.creators = new Set();
  });

  it('lets a regular member delete only their own messages and pin nothing', async () => {
    const result = await renderPermissions([
      message('$mine'),
      message('$theirs', { sender: OTHER }),
    ]);
    expect(result).toEqual({
      $mine: { canDelete: true, canPinEvent: false },
      $theirs: { canDelete: false, canPinEvent: false },
    });
  });

  it("lets a user at the redact level delete other people's messages", async () => {
    permissionState.powerLevels = { redact: 50, users: { [ME]: 50 }, state_default: 100 };
    const result = await renderPermissions([message('$theirs', { sender: OTHER })]);
    expect(result.$theirs).toEqual({ canDelete: true, canPinEvent: false });
  });

  it('lets a moderator pin when the room leaves pins at the state default', async () => {
    permissionState.powerLevels = { users: { [ME]: 50 }, state_default: 50 };
    const result = await renderPermissions([message('$theirs', { sender: OTHER })]);
    expect(result.$theirs.canPinEvent).toBe(true);
  });

  it('lets a user at a custom pin level below the moderators pin', async () => {
    permissionState.powerLevels = {
      users: { [ME]: 40 },
      events: { 'm.room.pinned_events': 40 },
    };
    const result = await renderPermissions([message('$mine')]);
    expect(result.$mine.canPinEvent).toBe(true);
  });

  it('keeps delete off when sending m.room.redaction is above the user', async () => {
    permissionState.powerLevels = { events: { 'm.room.redaction': 50 }, users: { [ME]: 0 } };
    const result = await renderPermissions([message('$mine')]);
    expect(result.$mine.canDelete).toBe(false);
  });

  it('withdraws Start linked thread when the joined room is upgraded', async () => {
    const roomId = '!room:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const room = new Room(roomId, mx, ME);
    room.updateMyMembership('join');
    // Sync re-emits room state changes on the client.
    mx.reEmitter.reEmit(room.currentState, [RoomStateEvent.Events]);
    const root = new MatrixEvent({
      event_id: '$root',
      room_id: roomId,
      sender: ME,
      type: EventType.RoomMessage,
      content: { msgtype: 'm.text', body: 'Thread root' },
    });
    const { renderer } = await mountMessages([root], room, '$root');
    const startAction = () =>
      renderer.root.findByProps({ 'data-message-id': '$root' }).props.onStartLinkedThread;
    expect(startAction()).toBeTypeOf('function');

    act(() => {
      room.currentState.setStateEvents([
        new MatrixEvent({
          event_id: '$upgrade',
          room_id: roomId,
          sender: ME,
          type: EventType.RoomTombstone,
          state_key: '',
          content: { replacement_room: '!replacement:example.org' },
        }),
      ]);
    });

    expect(startAction()).toBeUndefined();
    act(() => renderer.unmount());
  });

  it('does not reopen the start-linked dialog when returning to a thread in the same timeline', async () => {
    const roomId = '!room:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const room = new Room(roomId, mx, ME);
    room.updateMyMembership('join');
    const root = new MatrixEvent({
      event_id: '$root',
      room_id: roomId,
      sender: ME,
      type: EventType.RoomMessage,
      content: { msgtype: 'm.text', body: 'Thread root' },
    });
    const { renderer, showThread, startLinkedDialog } = await mountMessages([root], room, '$root');
    const start = renderer.root.findByProps({ 'data-message-id': '$root' }).props
      .onStartLinkedThread as ComponentProps<typeof Message>['onStartLinkedThread'];
    expect(start).toBeTypeOf('function');
    act(() => start?.());
    expect(startLinkedDialog()).not.toBeNull();

    showThread('$root');
    expect(startLinkedDialog()).not.toBeNull();
    showThread('$other');
    expect(startLinkedDialog()).toBeNull();
    showThread('$root');
    expect(startLinkedDialog()).toBeNull();
    act(() => renderer.unmount());
  });

  it('keeps delete off for an already redacted message', async () => {
    const result = await renderPermissions([message('$gone', { isRedacted: true })]);
    expect(result.$gone.canDelete).toBe(false);
  });

  it('enables pinning for an admin allowed to change the pinned events', async () => {
    permissionState.powerLevels = {
      users: { [ME]: 100 },
      events: { 'm.room.pinned_events': 50 },
    };
    const result = await renderPermissions([
      message('$mine'),
      message('$theirs', { sender: OTHER }),
    ]);
    expect(result).toEqual({
      $mine: { canDelete: true, canPinEvent: true },
      $theirs: { canDelete: true, canPinEvent: true },
    });
  });

  it('keeps pinning off for an admin below the pinned events level', async () => {
    permissionState.powerLevels = {
      users: { [ME]: 100 },
      events: { 'm.room.pinned_events': 150 },
    };
    const result = await renderPermissions([message('$mine')]);
    expect(result.$mine.canPinEvent).toBe(false);
  });

  it('gives a privileged room creator every action', async () => {
    permissionState.creators = new Set([ME]);
    permissionState.powerLevels = { users: {}, redact: 100, events: { 'm.room.redaction': 100 } };
    const result = await renderPermissions([message('$theirs', { sender: OTHER })]);
    expect(result.$theirs).toEqual({ canDelete: true, canPinEvent: true });
  });
});
