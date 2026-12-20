// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { useContext, type ComponentProps, type ReactNode } from 'react';
import {
  createClient,
  EventStatus,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomState,
  type EventTimelineSet,
  type Relations,
} from 'matrix-js-sdk';
import type {
  CryptoBackend,
  EventDecryptionResult,
} from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { createEditor } from 'slate';
import { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { ClientPlugin } from '../../../client-sdk/core';
import type { MessageDecorationProps } from '../../plugins/messageDecoration';
import {
  create,
  makeEvent,
  makeRoom,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  matrixClientMock,
  mentionClickMock,
  messageContentMock,
  navigateRoomMock,
  navigateRoomThreadMock,
  openUserRoomProfileMock,
  settingsState,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';
import { MessageLayout } from '../../preferences/settings';
import { MessageEvent } from '../../matrix/types/room';
import * as roomEdits from '../../matrix/room';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { RenderMessageContent } from '../../messages/content/RenderMessageContent';
import { buildCanvasResponseContent } from '../../messages/canvas/canvasMessages';
import { LiveReplyMessageContent } from './LiveReplyMessageContent';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';
import type { TimelineMessageData, TimelineMessageRow } from './types';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import { RoomSettingsPage } from '../../navigation/roomSettingsState';
import { NO_VOICE_TRANSCRIPTS } from '../../messages/voiceTranscripts';
import { NO_MODEL_CHANGES } from '../../messages/modelChanges';
import { PasteAttachmentsContext } from '../../messages/pasteAttachments';
import { ROOM_THREAD_MODE_EVENT } from '../../matrix/protocol/roomThreadMode';
import { SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { attachmentSendRows } from '../attachmentSendRows';
import type { GetReaderScrollWait } from '../useReaderScrollWait';
import { indexMessageConversations } from './useMessageConversation';

vi.mock('../../messages/edit/MessageEditor', () => ({ MessageEditor: () => null }));

const startFork = vi.hoisted(() => vi.fn());
vi.mock('../../threads/fork/useStartThreadFork', () => ({ useStartThreadFork: () => startFork }));

const forksByPoint = vi.hoisted(() => ({
  value: new Map<string, Array<{ threadId: string; ts: number }>>(),
  asked: [] as Array<[string | undefined, string | undefined]>,
  empty: new Map(),
}));
vi.mock('../../threads/fork/useThreadForks', () => ({
  useRoomThreadForks: () => undefined,
  useThreadForks: (room: { roomId: string }, threadId: string | undefined) => {
    forksByPoint.asked.push([room.roomId, threadId]);
    return threadId ? forksByPoint.value : forksByPoint.empty;
  },
}));
vi.mock('../../threads/fork/ThreadForksChip', async () => {
  const ReactImport = await import('react');
  return {
    ThreadForksChip: (props: Record<string, unknown>) =>
      ReactImport.createElement('forks-chip', props),
  };
});
/** The forks chip of each row, by event ID: the chips the rows hand their message as reactions. */
const forkChips = async (renderer: ReturnType<typeof create>) => {
  const { Message } = await import('../../messages/Message');
  const { ThreadForksChip } = await import('../../threads/fork/ThreadForksChip');
  return renderer.root.findAllByType(Message).flatMap(({ props }) => {
    const chips = (props.reactions?.props.children as unknown[] | undefined)?.filter(
      (child): child is { type: unknown; props: Record<string, unknown> } =>
        typeof child === 'object' &&
        child !== null &&
        (child as { type?: unknown }).type === ThreadForksChip
    );
    return (chips ?? []).map((chip) => ({
      eventId: props.mEvent.getId() as string,
      props: chip.props,
    }));
  });
};

const openRoomSettings = vi.hoisted(() => vi.fn());
const decorateAnswer = vi.hoisted(() => vi.fn<(props: MessageDecorationProps) => void>());
vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example-links',
      version: '1.0.0',
      plugin: {
        messageLinks: [{ match: (url) => url.hostname === 'items.example', Component: () => null }],
        messageDecoration: [
          (props: MessageDecorationProps) => {
            decorateAnswer(props);
            return props.children;
          },
        ],
      } satisfies ClientPlugin,
    },
  ],
}));
// The shared harness already bypasses plugin renderers; exercise the agent's body without booting plugins.
vi.mock('../../plugins/messageBodyFormatters', () => ({
  useMessageBodyFormatter: () => undefined,
}));
vi.mock('../../messages/url-preview/UrlPreviewCard', () => ({
  UrlPreviewCard: ({ url }: { url: string }) =>
    url.startsWith('https://youtu.be/') ? <button type="button" aria-label="Play video" /> : null,
  UrlPreviewHolder: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
// Its own test draws it; here only which row shows it counts.
vi.mock('../../messages/ModelChangeMarker', () => ({ ModelChangeMarker: () => null }));
vi.mock('../../messages/TriggerWakeMarker', () => ({ TriggerWakeMarker: () => null }));
vi.mock('../../messages/TodoPokeMarker', () => ({ TodoPokeMarker: () => null }));
vi.mock('../../navigation/useRoomSettingsState', () => ({
  useOpenRoomSettings: () => openRoomSettings,
}));

vi.mock('../../messages/thread-summary/ThreadSummaryMarker', async () => {
  const ReactImport = await import('react');
  return {
    ThreadSummaryMarker: (props: Record<string, unknown>) =>
      ReactImport.createElement('summary-marker', props),
  };
});

const summaryEvent = (id: string, opts: { roomId?: string; threadRootId?: string } = {}) =>
  makeEvent(id, {
    ...(opts.roomId ? { roomId: opts.roomId } : {}),
    threadRootId: opts.threadRootId ?? '$thread',
    content: {
      msgtype: 'm.notice',
      body: 'Fixing token refresh',
      'io.mindroom.thread_summary': {
        version: 1,
        summary: 'Fixing token refresh',
        message_count: 21,
      },
    },
  }) as unknown as MatrixEvent;
const snoozeEndedEvent = (id: string, sender: string) =>
  makeEvent(id, {
    sender,
    threadRootId: '$thread',
    content: {
      msgtype: 'm.text',
      body: '\u23f0 Snooze ended: check CI',
      'io.mindroom.thread_snooze': { event: 'ended', until: '2026-11-13T09:00:00Z' },
    },
  }) as unknown as MatrixEvent;
const skillReviewEvent = (id: string, sender: string) =>
  makeEvent(id, {
    sender,
    threadRootId: '$thread',
    content: {
      msgtype: 'm.notice',
      body: '\u{1f4be} Skill review: updated `developing-mindroom-chat`',
      'io.mindroom.skill_review': { changes: { 'developing-mindroom-chat': 'updated' } },
    },
  }) as unknown as MatrixEvent;
const COMPACTION_SENT = 1_794_940_102_256;
const compactionNoticeEvent = (id: string, sender: string) =>
  makeEvent(id, {
    sender,
    ts: COMPACTION_SENT,
    threadRootId: '$thread',
    content: {
      msgtype: 'm.notice',
      body: '\u{1f4e6} Compacted 24 runs: 366,804 \u2192 6,336 / 351,792 history budget',
      'io.mindroom.compaction': {
        version: 3,
        mode: 'manual',
        status: 'success',
        before_tokens: 366_804,
        after_tokens: 6336,
        history_budget_tokens: 351_792,
      },
    },
  }) as unknown as MatrixEvent;
const encryptedEvent = (id: string, content = {}, sender = '@alice:example.org') =>
  new MatrixEvent({
    event_id: id,
    type: MessageEvent.RoomMessageEncrypted,
    room_id: '!room:example.org',
    sender,
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'opaque',
      ...content,
    },
  });
const mockCrypto = () => {
  let resolve!: (result: EventDecryptionResult) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<EventDecryptionResult>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  const backend = { decryptEvent: () => promise } as unknown as CryptoBackend;
  matrixClientMock.getCrypto.mockReturnValue(backend);
  matrixClientMock.decryptEventIfNeeded.mockImplementation((event) =>
    event.attemptDecryption(backend)
  );
  return { resolve, reject, backend };
};
const summaryMarkers = (renderer: ReturnType<typeof create>) =>
  renderer.root.findAll((node) => (node.type as unknown) === 'summary-marker');
const renderedContent = (renderer: ReturnType<typeof create>) =>
  renderer.root.findAll(
    (node) => node.type === RenderMessageContent && typeof node.props.msgType === 'string'
  );

const rowFor = (event: MatrixEvent, index = 0, previousEventId?: string): TimelineMessageRow => ({
  eventId: event.getId()!,
  event,
  index,
  previousEventId,
  timelineSet: {} as EventTimelineSet,
  collapse: false,
  highlighted: true,
});

const mountFeature = async (
  rows: TimelineMessageRow[],
  threadId?: string,
  forkPrefixEventIds?: ReadonlySet<string>,
  options?: {
    room?: Room;
    forkTargetRoom?: Room;
    tilePlacement?: { start: number };
    replyCards?: TimelineMessageData['replyCards'];
    attachmentSends?: TimelineMessageData['attachmentSends'];
    messageConversation?: TimelineMessageData['messageConversation'];
    pasteAttachments?: TimelineMessageData['pasteAttachments'];
    getReaderScrollWait?: GetReaderScrollWait;
  }
) => {
  const { useTimelineMessageFeature } = await import('./useTimelineMessageFeature');
  const { renderTimelineTiles } = await import('../roomTimelineRows');
  const room = options?.room ?? (makeRoom({ liveEvents: [] }) as unknown as Room);
  const editor = createEditor();
  let feature!: ReturnType<typeof useTimelineMessageFeature>;
  const data = {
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
    replyCards: options?.replyCards,
    attachmentSends: options?.attachmentSends,
    messageConversation: options?.messageConversation,
    pasteAttachments: options?.pasteAttachments,
    modelChanges: NO_MODEL_CHANGES,
    forkPrefixEventIds,
  };
  const Harness = () => {
    feature = useTimelineMessageFeature({
      room,
      forkTargetRoom: options?.forkTargetRoom,
      editor,
      threadId,
      showThreadRepliesInRoom: !!options?.getReaderScrollWait,
      getReaderScrollWait: options?.getReaderScrollWait,
      messageLayout: MessageLayout.Compact,
      messageSpacing: '400',
      hideActivity: false,
    });
    const placement = options?.tilePlacement;
    const events = rows.map(({ event }) => event);
    const content = placement
      ? renderTimelineTiles({
          threadId,
          threadEvents: events,
          roomWindowRows: events,
          virtualItems: rows.map(({ eventId: key, index }) => ({
            key,
            index,
            start: placement.start,
            end: placement.start + 40,
            size: 40,
            lane: 0,
          })),
          ignoredUsersSet: new Set(),
          showHiddenEvents: false,
          timelineSet: rows[0]!.timelineSet,
          focusItem: undefined,
          messageData: data,
          renderEvent: feature.renderEvent,
          isLiveExpansionCandidate: feature.isLiveExpansionCandidate,
          isQuietMarkerRow: feature.isQuietMarkerRow,
          measureElement: () => undefined,
        })
      : rows.map((row) => feature.renderEvent(row, data));
    return feature.wrapExpansion(<>{content}</>);
  };
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(<Harness />);
  });
  return {
    renderer,
    feature: () => feature,
    room: () => room,
    data,
    update: () => act(() => renderer.update(<Harness />)),
  };
};

let ReplyBody: typeof RenderMessageContent;
importBeforeTests(async () => {
  // This suite checks the real expand-once behavior.
  vi.doUnmock('../CollapsibleMessage');
  // The seam tests opt in to the real reply body and its disclosures.
  vi.doUnmock('../../messages/content/MsgTypeRenderers');
  vi.doUnmock('../../messages/content/FallbackContent');
  vi.doUnmock('../../messages/layout/layout');
  vi.doUnmock('../../rich-text/CustomHtml.css');
  // Distinguish the chosen summary card from the shared harness's other passthroughs.
  vi.doMock('../../messages/thread-summary/ThreadSummaryCard', () => ({
    ThreadSummaryCard: () => null,
  }));
  await import('../RoomTimeline');
  ({ RenderMessageContent: ReplyBody } = await vi.importActual<
    typeof import('../../messages/content/RenderMessageContent')
  >('../../messages/content/RenderMessageContent'));
});

it('proves only the encrypted revision shown, including a held checkpoint', async () => {
  const key = 'io.mindroom.event_nonce';
  const nonce = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
  const sender = '@mindroom_helper:example.org';
  const relation = { rel_type: 'm.replace', event_id: '$answer' };
  const original = encryptedEvent(
    '$answer',
    { 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } },
    sender
  );
  const reply = (body: string) => ({
    msgtype: 'm.text',
    body,
    'io.mindroom.stream_status': 'streaming',
  });
  const decrypt = (event: MatrixEvent, content: Record<string, unknown>) =>
    event.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: { type: 'm.room.message', content } }),
    } as Pick<CryptoBackend, 'decryptEvent'> as CryptoBackend);
  await decrypt(original, { ...reply('First answer'), [key]: nonce(0) });
  const edits: MatrixEvent[] = [];
  const row = {
    ...rowFor(original),
    timelineSet: {
      relations: {
        getChildEventsForEvent: (_: string, type: string) =>
          type === 'm.replace' ? { getRelations: () => edits } : undefined,
      },
    } as unknown as EventTimelineSet,
  };
  const actual = await vi.importActual<typeof roomEdits>('../../matrix/room');
  const resolveEdit = vi
    .spyOn(roomEdits, 'getEditedEvent')
    .mockImplementation(actual.getEditedEvent);
  const resolveContent = vi
    .spyOn(roomEdits, 'getLatestMessageContent')
    .mockImplementation(actual.getLatestMessageContent);
  matrixClientMock.getUserId.mockReturnValue('@viewer:example.org');
  vi.stubGlobal('crypto', webcrypto);
  messageContentMock.render = (_, props) => (
    <ClientConfigProvider value={{}}>
      <ReplyBody {...props} />
    </ClientConfigProvider>
  );
  let scrollWait: ReturnType<GetReaderScrollWait>;
  const event = () => decorateAnswer.mock.lastCall?.[0].event;
  const expectProof = async (effectiveEventId: string, revisionProof: string) => {
    await vi.waitFor(
      async () => {
        await act(async () => {});
        expect(event()?.revisionProof).toBe(revisionProof);
      },
      { timeout: 750 }
    );
    expect(event()).toMatchObject({ eventId: '$answer', effectiveEventId, revisionProof });
    expect(event()?.content).not.toHaveProperty([key]);
  };
  try {
    decorateAnswer.mockClear();
    const { data, update } = await mountFeature([row], undefined, undefined, {
      getReaderScrollWait: () => scrollWait,
    });
    data.messageConversation = indexMessageConversations([original], row.timelineSet);
    update();
    // Python hashlib.sha256 and urlsafe_b64encode, with each synthetic nonce made from 32 equal bytes.
    await expectProof('$answer', 'HWkAHRuZndYuGBUddjIm7aoSzdwIVYZUqe0bBKhpHZ4');
    const newest = encryptedEvent('$edit-b', { 'm.relates_to': relation }, sender);
    newest.event.origin_server_ts = 2;
    edits.push(newest);
    update();
    expect(event()?.content.body).toBe('First answer');
    expect(event()?.effectiveEventId).toBeUndefined();
    expect(event()).not.toHaveProperty('revisionProof');

    let finishScroll!: () => void;
    const rest = new Promise<void>((resolve) => {
      finishScroll = resolve;
    });
    scrollWait = { rest, preserveLiveEnd: vi.fn() };
    await decrypt(newest, {
      ...reply('* Updated answer'),
      [key]: nonce(2),
      'm.new_content': { ...reply('Updated answer'), [key]: nonce(1) },
    });
    update();
    expect(event()?.content.body).toBe('First answer');
    await expectProof('$answer', 'HWkAHRuZndYuGBUddjIm7aoSzdwIVYZUqe0bBKhpHZ4');
    scrollWait = undefined;
    await act(async () => {
      finishScroll();
      await rest;
    });
    await expectProof('$edit-b', '2EOAXatw7hkCx7emD4OsF63TEWDb_CYVhRNLA8EmhyE');
    expect(event()?.content.body).toBe('Updated answer');

    vi.stubGlobal('crypto', undefined);
    update();
    expect(event()?.effectiveEventId).toBeUndefined();
    expect(event()).not.toHaveProperty('revisionProof');
    vi.stubGlobal('crypto', webcrypto);

    const invalid = encryptedEvent(
      '$invalid',
      { 'm.relates_to': relation, [key]: nonce(2) },
      sender
    );
    invalid.event.origin_server_ts = 3;
    await decrypt(invalid, {
      ...reply('* Nested only'),
      'm.new_content': { ...reply('Nested only'), [key]: nonce(2) },
    });
    edits.push(invalid);
    update();
    expect(event()?.content.body).toBe('Nested only');
    expect(event()?.effectiveEventId).toBeUndefined();
    expect(event()).not.toHaveProperty('revisionProof');
    expect(event()?.content).not.toHaveProperty([key]);

    const clearEdit = new MatrixEvent({
      ...invalid.event,
      event_id: '$clear-edit',
      origin_server_ts: 4,
      type: 'm.room.message',
      content: {
        ...reply('* Plain edit'),
        'm.relates_to': relation,
        'm.new_content': reply('Plain edit'),
      },
    });
    edits.push(clearEdit);
    update();
    expect(event()?.content.body).toBe('Plain edit');
    expect(event()?.effectiveEventId).toBeUndefined();
    expect(event()).not.toHaveProperty('revisionProof');
  } finally {
    matrixClientMock.getUserId.mockReturnValue('@alice:example.org');
    vi.unstubAllGlobals();
    resolveEdit.mockRestore();
    resolveContent.mockRestore();
  }
});

it.each(['thread', 'Classic'] as const)(
  'decorates the revision actually shown in %s',
  async (view) => {
    const actual = await vi.importActual<typeof roomEdits>('../../matrix/room');
    const resolveEdit = vi
      .spyOn(roomEdits, 'getEditedEvent')
      .mockImplementation(actual.getEditedEvent);
    const resolveContent = vi
      .spyOn(roomEdits, 'getLatestMessageContent')
      .mockImplementation(actual.getLatestMessageContent);
    messageContentMock.render = (_, props) => (
      <ClientConfigProvider value={{}}>
        <ReplyBody {...props} />
      </ClientConfigProvider>
    );
    decorateAnswer.mockClear();
    const sender = '@mindroom_helper:example.org';
    const original = new MatrixEvent({
      event_id: '$answer',
      type: 'm.room.message',
      room_id: '!room:example.org',
      sender,
      origin_server_ts: 1,
      content: {
        msgtype: 'm.text',
        body: 'First response',
        'io.mindroom.stream_status': 'streaming',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
      },
    });
    const edit = (id: string | undefined, body: string, ts = 2) =>
      new MatrixEvent({
        event_id: id,
        type: 'm.room.message',
        room_id: original.getRoomId(),
        sender,
        origin_server_ts: ts,
        content: {
          msgtype: 'm.text',
          body: `* ${body}`,
          'm.relates_to': { rel_type: 'm.replace', event_id: '$answer' },
          'm.new_content': { msgtype: 'm.text', body, 'io.mindroom.stream_status': 'streaming' },
        },
      });
    const bundle = (replacement: MatrixEvent) =>
      original.setUnsigned({ 'm.relations': { 'm.replace': replacement.event } });
    const edits: MatrixEvent[] = [];
    const row = {
      ...rowFor(original),
      timelineSet: {
        relations: {
          getChildEventsForEvent: (id: string, relType: string) =>
            id === '$answer' && relType === 'm.replace' ? { getRelations: () => edits } : undefined,
        },
      } as unknown as EventTimelineSet,
    };
    let scrollWait: ReturnType<GetReaderScrollWait>;
    const threadId = view === 'thread' ? '$thread' : undefined;
    const expectShown = (body: string, effectiveEventId: string | undefined) => {
      const props = decorateAnswer.mock.lastCall?.[0];
      expect(props?.event.content.body).toBe(body);
      expect(props?.event.eventId).toBe('$answer');
      expect(props?.event).toHaveProperty('effectiveEventId', effectiveEventId);
      expect(props?.conversation).toEqual({
        threadId: '$thread',
        latestEventId: '$answer',
        isLatestInConversation: true,
      });
    };
    try {
      const { data, update } = await mountFeature(
        [row],
        threadId,
        undefined,
        view === 'Classic' ? { getReaderScrollWait: () => scrollWait } : undefined
      );
      data.messageConversation = indexMessageConversations([original], row.timelineSet, {
        threadId,
      });
      update();
      expectShown('First response', '$answer');

      let finishScroll!: () => void;
      const rest = new Promise<void>((resolve) => {
        finishScroll = resolve;
      });
      if (view === 'Classic') scrollWait = { rest, preserveLiveEnd: vi.fn() };
      // The bundle and loaded edit share a timestamp; the resolver picks the loaded edit.
      bundle(edit('$edit-a', 'Earlier response'));
      edits.push(edit('$edit-b', 'Updated response'));
      update();
      if (view === 'Classic') {
        expectShown('First response', '$answer');
        scrollWait = undefined;
        await act(async () => {
          finishScroll();
          await rest;
        });
      }
      expectShown('Updated response', '$edit-b');

      // Now a newer bundle wins even though the answer body is identical.
      bundle(edit('$edit-c', 'Updated response'));
      update();
      expectShown('Updated response', '$edit-c');

      const paginated = new MatrixEvent({
        ...original.event,
        event_id: '$older',
        origin_server_ts: 0,
        unsigned: {},
      });
      data.messageConversation = indexMessageConversations([paginated, original], row.timelineSet, {
        threadId,
      });
      update();
      expectShown('Updated response', '$edit-c');

      const provisional = edit('$pending-edit', 'Pending response', 3);
      provisional.setStatus(EventStatus.SENDING);
      edits.push(provisional);
      update();
      expectShown('Pending response', undefined);

      edits.push(edit(undefined, 'Unidentified response', 4));
      update();
      expectShown('Unidentified response', undefined);
    } finally {
      resolveEdit.mockRestore();
      resolveContent.mockRestore();
    }
  }
);

it('folds long thread text without clipping the YouTube preview or its Play button', async () => {
  messageContentMock.render = (_, props) => (
    <ClientConfigProvider value={{}}>
      <ReplyBody {...props} />
    </ClientConfigProvider>
  );
  settingsState.urlPreview = true;
  const url = 'https://youtu.be/ExAmplE_0-1';
  const body = `Field notes\n${'A line of text for the trail guide.\n'.repeat(40)}Trail video`;
  const event = makeEvent('$with-video', {
    sender: '@reader:example.org',
    threadRootId: '$thread',
    content: {
      msgtype: 'm.text',
      body,
      format: 'org.matrix.custom.html',
      formatted_body: `<p>Field notes</p><p>${'A line of text for the trail guide.<br>'.repeat(40)}<a href="${url}">Trail video</a></p>`,
    },
  }) as unknown as MatrixEvent;
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    ({ renderer } = await mountFeature([rowFor(event)], '$thread'));
  });

  const text = renderer.root.findByProps({ 'data-expanded': false });
  expect(text.props.style).toMatchObject({ maxHeight: '11em', overflow: 'hidden' });
  expect(text.findAllByType('p').some((node) => node.children.includes('Field notes'))).toBe(true);
  expect(renderer.root.findByProps({ 'aria-controls': text.props.id }).props['aria-expanded']).toBe(
    false
  );
  const play = { 'aria-label': 'Play video' };
  expect(renderer.root.findAllByProps(play).some((node) => node.type === 'button')).toBe(true);
  expect(text.findAllByProps(play)).toHaveLength(0);
});

it.each(['m.poll.start', 'org.matrix.msc3381.poll.start'])(
  'always expands a %s card so the poll options and controls are not clipped',
  async (type) => {
    const { CollapsibleMessage } = await import('../CollapsibleMessage');
    const poll = makeEvent('$poll-start', {
      type,
      threadRootId: '$thread',
    }) as unknown as MatrixEvent;
    const { renderer } = await mountFeature([rowFor(poll)], '$thread');
    expect(renderer.root.findByType(CollapsibleMessage).props.collapseMode).toBe('always-expanded');
  }
);

it.each([
  {
    name: 'a ThreadSummaryCard',
    content: {
      msgtype: 'm.notice',
      body: 'Field notes at https://journal.example/guide',
      'io.mindroom.thread_summary': { version: 1 },
    },
    mode: 'always-expanded',
  },
  {
    name: 'a canvas receipt whose data contains a URL',
    content: buildCanvasResponseContent(
      {
        eventId: '$canvas',
        revisionEventId: '$canvas',
        agentUserId: '@mindroom_helper:example.org',
        agentName: 'Helper',
      },
      { data: { page: 'https://journal.example/guide' } }
    ),
    mode: 'default',
  },
  {
    name: 'ordinary text without a previewable URL',
    content: { msgtype: 'm.text', body: 'These field notes mention journal.example.' },
    mode: 'default',
  },
  {
    name: 'an inline-code URL whose fallback body has no backticks',
    content: {
      msgtype: 'm.text',
      body: 'https://journal.example/guide',
      format: 'org.matrix.custom.html',
      formatted_body: '<code>https://journal.example/guide</code>',
    },
    mode: 'default',
  },
  {
    name: 'text with only a plugin-handled URL',
    content: { msgtype: 'm.text', body: 'See https://items.example/7' },
    mode: 'default',
  },
])('retains the outer fold for $name with URL previews enabled', async ({ content, mode }) => {
  const { CollapsibleMessage } = await import('../CollapsibleMessage');
  settingsState.urlPreview = true;
  if (mode === 'always-expanded') {
    messageContentMock.render = (_, props) => (
      <ClientConfigProvider value={{}}>
        <ReplyBody {...props} />
      </ClientConfigProvider>
    );
  }
  const event = makeEvent('$preview-less', {
    sender: '@reader:example.org',
    threadRootId: '$thread',
    content,
  }) as unknown as MatrixEvent;
  const { renderer } = await mountFeature([rowFor(event)], '$thread');

  const fold = renderer.root.findByType(CollapsibleMessage);
  expect(fold.props.collapseMode).toBe(mode);
  expect(fold.findByType(RenderMessageContent).props).toMatchObject({
    urlPreview: true,
    wrapTextBody: undefined,
  });
  if (mode === 'always-expanded') {
    const { ThreadSummaryCard } = await import('../../messages/thread-summary/ThreadSummaryCard');
    expect(fold.findAllByType(ThreadSummaryCard)).toHaveLength(1);
  }
});

it('records only successful emoji additions from the message and chip handlers', async () => {
  const { Message } = await import('../../messages/Message');
  const { Reactions } = await import('../../messages/reactions/Reactions');
  const emoji = await import('../../emoji/recent-emoji-list');
  const { loadEmojiData } = await import('../../emoji/emojiData');
  await loadEmojiData();
  const transport = await import('../../messages/reactions/reactionToggle');
  const send = vi.spyOn(transport, 'toggleReaction').mockResolvedValue('added');
  const record = vi.spyOn(emoji, 'addRecentEmoji').mockResolvedValue(undefined);
  const relations = {} as Relations;
  const { renderer } = await mountFeature([
    {
      ...rowFor(makeEvent('$message') as unknown as MatrixEvent),
      timelineSet: {
        relations: { getChildEventsForEvent: () => relations },
      } as unknown as EventTimelineSet,
    },
  ]);
  try {
    const message = renderer.root.findByType(Message);
    const toggle = message.props.onReactionToggle as ComponentProps<
      typeof Message
    >['onReactionToggle'];
    const chip = message.props.reactions.props.children[0].props.onReactionToggle as ComponentProps<
      typeof Reactions
    >['onReactionToggle'];
    await act(async () => {
      toggle?.('👍️');
      await chip('$message', 'mxc://example.org/parrot', 'parrot', relations);
      await chip('$message', 'free text', undefined, relations);
      await chip('$message', '🛑', undefined, relations, true);
      toggle?.('😂', undefined, false); // Even text that happens to be an emoji stays unrecorded.
      send.mockResolvedValueOnce('removed');
      toggle?.('❤️');
      send.mockRejectedValueOnce(new Error('forbidden'));
      toggle?.('🎉');
    });
    expect(send).toHaveBeenCalledTimes(7);
    expect(record.mock.calls).toEqual([
      [matrixClientMock, '👍️'],
      [matrixClientMock, 'mxc://example.org/parrot'],
    ]);
  } finally {
    send.mockRestore();
    record.mockRestore();
    act(() => renderer.unmount());
  }
});

it.each([
  { name: 'a live reply', status: 'streaming', recorded: false },
  { name: 'a finished reply', status: 'completed', recorded: true },
  { name: 'an ordinary message', status: undefined, recorded: true },
])(
  'records a picked 🛑 as an emoji only if it is not a Stop on $name',
  async ({ status, recorded }) => {
    const { Message } = await import('../../messages/Message');
    const emoji = await import('../../emoji/recent-emoji-list');
    const { loadEmojiData } = await import('../../emoji/emojiData');
    await loadEmojiData();
    const transport = await import('../../messages/reactions/reactionToggle');
    const record = vi.spyOn(emoji, 'addRecentEmoji').mockResolvedValue(undefined);
    const content = {
      msgtype: 'm.text',
      body: 'A reply',
      ...(status && { 'io.mindroom.stream_status': status }),
    };
    const event = makeEvent('$reply', {
      ...(status && { sender: '@mindroom_helper:example.org' }),
      content,
    }) as unknown as MatrixEvent;
    const send = vi.spyOn(transport, 'toggleReaction').mockImplementation(() => {
      // The Stop can finish the reply before the reaction send is acknowledged.
      if (status === 'streaming') content['io.mindroom.stream_status'] = 'completed';
      return Promise.resolve('added');
    });
    const { renderer } = await mountFeature([rowFor(event)]);
    try {
      const toggle = renderer.root.findByType(Message).props.onReactionToggle as ComponentProps<
        typeof Message
      >['onReactionToggle'];
      await act(async () => toggle?.('🛑'));
      expect(send).toHaveBeenCalledExactlyOnceWith(
        matrixClientMock,
        expect.objectContaining({ targetEventId: '$reply', key: '🛑', resend: false })
      );
      expect(record.mock.calls).toEqual(recorded ? [[matrixClientMock, '🛑']] : []);
    } finally {
      send.mockRestore();
      record.mockRestore();
      act(() => renderer.unmount());
    }
  }
);

it('sends question options from the reaction picker without recording them as emoji usage', async () => {
  const { Message } = await import('../../messages/Message');
  const emoji = await import('../../emoji/recent-emoji-list');
  const { loadEmojiData } = await import('../../emoji/emojiData');
  await loadEmojiData();
  const transport = await import('../../messages/reactions/reactionToggle');
  const send = vi.spyOn(transport, 'toggleReaction').mockResolvedValue('added');
  const record = vi.spyOn(emoji, 'addRecentEmoji').mockResolvedValue(undefined);
  const question = makeEvent('$question', {
    sender: '@mindroom_helper:example.org',
    content: {
      msgtype: 'm.text',
      body: 'Which city?',
      'io.mindroom.interactive': {
        question_text: 'Which city?',
        options: { '✅': 'Lisbon', '1': 'Lisbon' },
      },
    },
  }) as unknown as MatrixEvent;
  const { renderer } = await mountFeature([rowFor(question)]);
  try {
    const toggle = renderer.root.findByType(Message).props.onReactionToggle as ComponentProps<
      typeof Message
    >['onReactionToggle'];
    await act(async () => {
      toggle?.('✅');
      toggle?.('👍');
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(
      1,
      matrixClientMock,
      expect.objectContaining({ targetEventId: '$question', key: '✅', resend: false })
    );
    expect(record).toHaveBeenCalledExactlyOnceWith(matrixClientMock, '👍');
  } finally {
    send.mockRestore();
    record.mockRestore();
    act(() => renderer.unmount());
  }
});

describe('steered reply seam', () => {
  const AGENT = '@mindroom_helper:example.org';
  const STEERED = { version: 1, status: 'completed', ended_for: 'steer' };
  const WORK = '<p>Checking.</p><p>🔧 <code>search</code> [1]</p>';
  const thinkingAndTools = {
    'io.mindroom.reasoning': { text: 'Looking for the source.', duration_ms: 6000 },
    'io.mindroom.tool_trace': {
      version: 2,
      events: [{ type: 'tool_call_completed', tool_name: 'search' }],
    },
  };
  const reply = (content: Record<string, unknown> = {}, sender = AGENT) =>
    makeEvent('$steered', {
      sender,
      threadRootId: '$thread',
      content: {
        msgtype: 'm.text',
        body: 'Partial answer.',
        format: 'org.matrix.custom.html',
        formatted_body: '<p>Partial answer.</p>',
        'io.mindroom.stream_status': 'completed',
        'io.mindroom.ai_run': STEERED,
        ...content,
      },
    }) as unknown as MatrixEvent;
  const seams = (renderer: ReturnType<typeof create>) =>
    renderer.root.findAllByProps({ 'data-steered-seam': '' });

  it.each([
    { name: 'completed prose' },
    { name: 'a URL preview', preview: true },
    { name: 'thinking and hidden tool calls', toolsOnly: true },
    { name: 'a long reply with collapsed work', long: true },
  ])('puts one seam outside the body fold after $name', async ({ preview, toolsOnly, long }) => {
    const { CollapsibleMessage } = await import('../CollapsibleMessage');
    messageContentMock.render = (_, props) => (
      <ClientConfigProvider value={{}}>
        <ReplyBody {...props} />
      </ClientConfigProvider>
    );
    settingsState.urlPreview = !!preview;
    const url = 'https://example.org/article';
    const prose = long ? 'Partial answer. '.repeat(100).trimEnd() : 'Partial answer.';
    const event = reply({
      ...(long || toolsOnly ? thinkingAndTools : {}),
      body: toolsOnly ? '🔧 `search` [1]' : preview ? `Source: ${url}` : prose,
      formatted_body: toolsOnly
        ? '<p>🔧 <code>search</code> [1]</p>'
        : `${long ? WORK : ''}<p>${preview ? `Source: ${url}` : prose}</p>`,
    });
    const { renderer } = await mountFeature([{ ...rowFor(event), highlighted: false }], '$thread');
    const fold = renderer.root.findByType(CollapsibleMessage);
    const [seam] = seams(renderer);
    expect(seams(renderer)).toHaveLength(1);
    expect(
      seam!
        .findAllByType('span')
        .some((node) => node.children.includes('Steered · continued below'))
    ).toBe(true);
    expect(fold.parent?.children[0]).toBe(fold);
    expect(fold.parent?.children[1]).toBe(seam!.parent);

    if (preview) expect(fold.findByProps({ url, ts: event.getTs() })).toBeDefined();
    else if (toolsOnly) {
      const cog = fold.findByProps({ 'data-tool-calls-fold': '' }).findByType('button');
      expect(cog.props['aria-expanded']).toBe(false);
      expect(
        fold.findAllByType('span').some((node) => node.children.includes('Thought for 6 s'))
      ).toBe(true);
    } else {
      expect(fold.findAllByType('p').some((node) => node.children.includes(prose))).toBe(true);
      if (long) {
        // Agent text never height-collapses; only the finished work folds.
        expect(fold.props.collapseMode).toBe('always-expanded');
        expect(fold.findByProps({ 'data-work-fold': '' }).props['aria-expanded']).toBe(false);
      }
    }
  });

  it('puts the seam on a long-text preview using metadata on the row event', async () => {
    const event = reply({
      msgtype: 'm.file',
      body: 'Response preview.',
      formatted_body: '<p>Response preview.</p>',
      url: 'mxc://example.org/long-reply',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
    // The body is not hydrated in this test: the row already has the run metadata.
    const { renderer } = await mountFeature([rowFor(event)], '$thread');
    expect(renderedContent(renderer)[0]!.props.getContent()).toMatchObject({
      body: 'Response preview.',
      'io.mindroom.ai_run': STEERED,
    });
    expect(seams(renderer)).toHaveLength(1);
  });

  it('keeps the same seam as the timeline jump highlight clears', async () => {
    const { Message } = await import('../../messages/Message');
    const rows = [rowFor(reply())];
    const { renderer, update } = await mountFeature(rows, '$thread');
    expect(renderer.root.findByType(Message).props.highlight).toBe(true);
    expect(seams(renderer)).toHaveLength(1);
    const [seam] = seams(renderer);

    rows[0] = { ...rows[0]!, highlighted: false };
    update();
    expect(renderer.root.findByType(Message).props.highlight).toBe(false);
    expect(seams(renderer)).toHaveLength(1);
    expect(seams(renderer)[0]).toBe(seam);
  });

  it.each([false, true])('puts the seam after attached cards (read-only: %s)', async (readOnly) => {
    const reminder = {
      taskId: 'task-1',
      status: 'pending',
      threadId: '$thread',
      newThread: false,
      executeAt: null,
      description: 'Check CI',
    };
    const row = { ...rowFor(reply()), highlighted: false };
    const { renderer } = await mountFeature(
      [row],
      '$thread',
      readOnly ? new Set([row.eventId]) : undefined,
      {
        replyCards: {
          hiddenEventIds: new Set(),
          byReply: new Map([[row.eventId, [{ reminder }]]]),
        },
      }
    );
    expect(renderedContent(renderer)[0]?.props.readOnly).toBe(readOnly);
    const tail = renderer.root.findAll(
      (node) =>
        typeof node.type === 'string' &&
        (node.props['data-steered-seam'] !== undefined || node.children.includes('Check CI'))
    );
    expect(tail.map((node) => node.props['data-steered-seam'] ?? node.children[0])).toEqual([
      'Check CI',
      '',
    ]);
  });

  it.each([
    {
      name: 'an error',
      aiRun: { ...STEERED, error: { kind: 'timeout', title: 'Timeout', summary: 'No response.' } },
    },
    { name: 'a cancelled run', aiRun: { ...STEERED, status: 'cancelled' } },
    { name: 'a cancelled stream with completed run metadata', streamStatus: 'cancelled' },
    { name: 'a retry streaming over completed run metadata', streamStatus: 'streaming' },
    { name: 'a human sender', sender: '@colleague:example.org' },
    { name: 'a foreign agent sender', sender: '@mindroom_helper:elsewhere.org' },
    { name: 'a normally completed run', aiRun: { version: 1, status: 'completed' } },
  ])('hides the seam for $name', async ({ aiRun, streamStatus, sender }) => {
    const event = reply(
      {
        'io.mindroom.ai_run': aiRun ?? STEERED,
        'io.mindroom.stream_status': streamStatus ?? 'completed',
      },
      sender
    );
    const { renderer } = await mountFeature([{ ...rowFor(event), highlighted: false }]);
    expect(seams(renderer)).toHaveLength(0);
  });

  it('hides the seam when a newer edit could not be decrypted', async () => {
    const row = { ...rowFor(reply()), highlighted: false };
    const edit = encryptedEvent(
      '$edit',
      { 'm.relates_to': { event_id: row.eventId, rel_type: 'm.replace' } },
      AGENT
    );
    await edit.attemptDecryption({
      decryptEvent: async () => {
        throw new Error('missing key');
      },
    } as unknown as CryptoBackend);
    row.timelineSet = {
      relations: {
        getChildEventsForEvent: (_id: string, relType: string) =>
          relType === 'm.replace' ? { getRelations: () => [edit] } : undefined,
      },
    } as unknown as EventTimelineSet;
    const { hasUndecryptedNewerEdit } =
      await vi.importActual<typeof roomEdits>('../../matrix/room');
    const editGuard = vi
      .spyOn(roomEdits, 'hasUndecryptedNewerEdit')
      .mockImplementation(hasUndecryptedNewerEdit);
    try {
      const { renderer } = await mountFeature([row]);
      expect(
        renderer.root.findAllByProps({ 'data-edit-not-decrypted': true }).length
      ).toBeGreaterThan(0);
      expect(seams(renderer)).toHaveLength(0);
    } finally {
      editGuard.mockRestore();
    }
  });
});

describe('timeline message feature', () => {
  it('shares framing while retaining message, approval and sticker edit/reply policy', async () => {
    const events = [
      MessageEvent.RoomMessage,
      MINDROOM_TOOL_APPROVAL_EVENT,
      MessageEvent.Sticker,
    ].map((type, index) => {
      const event = makeEvent(`$${index}`, { type }) as unknown as MatrixEvent;
      Object.defineProperty(event, 'replyEventId', { value: '$target' });
      return event;
    });
    const { renderer, data, update } = await mountFeature(
      events.map((event, index) => rowFor(event, index))
    );
    events.forEach((event) =>
      data.threadRecordMap.set(event.getId()!, {
        roomId: '!room:example.org',
        threadRootId: event.getId(),
        status: { isKnownThreadRoot: true, replyCount: 1, isResolved: false },
        presentation: { replyParticipantIds: [] },
      })
    );
    update();
    const messages = events.map((event) =>
      renderer.root.findByProps({ 'data-message-id': event.getId() })
    );
    expect(messages.map((message) => !!message.props.onEditId)).toEqual([true, false, false]);
    expect(messages.map((message) => !!message.props.reply)).toEqual([true, true, false]);
    expect(messages.map((message) => !!message.props.reactions)).toEqual([true, true, false]);
    expect(messages.map((message) => message.props.highlight)).toEqual([true, true, true]);
    await act(() => messages[0]!.props.onEditId('$0'));
    expect(renderer.root.findByProps({ 'data-message-id': '$0' }).props.editDraft?.status).toBe(
      'editing'
    );
    expect(messages[1]!.props.editDraft).toBeUndefined();
    expect(messages[2]!.props.editDraft).toBeUndefined();
  });

  it('gives message content its event ID so tool calls can find their approval cards', async () => {
    const event = makeEvent('$reply', { type: MessageEvent.RoomMessage }) as unknown as MatrixEvent;
    const { renderer } = await mountFeature([rowFor(event)]);
    expect(renderedContent(renderer).map((node) => node.props.eventId)).toContain('$reply');
  });

  it('captures each predecessor before adjacent reply elements render', async () => {
    const events = ['$first', '$second', '$fallback'].map(
      (id) => new MatrixEvent({ event_id: id, type: MessageEvent.RoomMessage, content: {} })
    );
    Object.defineProperty(events[0], 'replyEventId', { value: '$older' });
    Object.defineProperty(events[1], 'replyEventId', { value: '$first' });
    Object.defineProperty(events[2], 'replyEventId', { value: '$older' });
    events[2]!.getWireContent = () => ({
      'm.relates_to': { rel_type: 'm.thread', is_falling_back: true },
    });
    let previousEventId = '$older';
    const rows = events.map((event, index) => {
      const row = rowFor(event, index, previousEventId);
      previousEventId = event.getId()!;
      return row;
    });
    const { renderer } = await mountFeature(rows, '$root');
    expect(
      events.map(
        (event) => !!renderer.root.findByProps({ 'data-message-id': event.getId() }).props.reply
      )
    ).toEqual([false, false, false]);
  });

  it('returns state and unsupported-event null results synchronously', async () => {
    const { feature, data } = await mountFeature([]);
    const event = makeEvent('$state', {
      type: 'example.hidden',
      stateKey: '',
    }) as unknown as MatrixEvent;
    expect(feature().renderEvent(rowFor(event), data)).toBeNull();
    const unknown = makeEvent('$unknown', { type: 'example.unknown' }) as unknown as MatrixEvent;
    expect(feature().renderEvent(rowFor(unknown), data)).toBeNull();
  });

  it('preserves known-state precedence and the row highlight', async () => {
    const event = makeEvent('$name', {
      type: 'm.room.name',
      stateKey: '',
    }) as unknown as MatrixEvent;
    const { renderer } = await mountFeature([rowFor(event)]);
    expect(renderer.root.findByProps({ 'data-message-id': '$name' }).props.highlight).toBe(true);
  });

  it('keeps predecessor capture in the real timeline render batch', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const ControlledTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
    const root = makeEvent('$root');
    const first = makeEvent('$first', { threadRootId: '$root' });
    const second = makeEvent('$second', { threadRootId: '$root' });
    const fallback = makeEvent('$fallback', { threadRootId: '$root' });
    const replies = [first, second, fallback];
    replies.forEach((event, index) => {
      Object.defineProperty(event, 'replyEventId', { value: index === 1 ? '$first' : '$older' });
      Object.assign(event, {
        getWireContent: () => ({
          'm.relates_to': {
            rel_type: 'm.thread',
            event_id: '$root',
            is_falling_back: index === 2,
          },
        }),
      });
    });
    threadRenderStateMock.threadEvents = [root, ...replies];
    const room = makeRoom({ liveEvents: [root] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<ControlledTimeline room={room} threadId="$root" />);
      await flushAsyncWork(1);
    });
    expect(
      replies.map(
        (event) => !!renderer.root.findByProps({ 'data-message-id': event.getId() }).props.reply
      )
    ).toEqual([true, false, false]);
  });

  it('consumes each expand-once mark for a memoized live row', async () => {
    const event = makeEvent('$live', {
      sender: '@reader:example.org',
      content: { msgtype: 'm.text', body: 'A line of text\n'.repeat(30) },
    }) as unknown as MatrixEvent;
    const tilePlacement = { start: 0 };
    const { feature, renderer, update } = await mountFeature(
      [rowFor(event)],
      undefined,
      undefined,
      {
        tilePlacement,
      }
    );
    const fold = () => renderer.root.find((node) => node.props.expansionKey === '$live');
    const expanded = () =>
      renderer.root.find((node) => typeof node.props['data-expanded'] === 'boolean').props[
        'data-expanded'
      ];
    const consume = fold().props.onInitialExpandConsumed;
    tilePlacement.start = 100;
    update();
    expect(fold().props.onInitialExpandConsumed).toBe(consume);

    act(() => feature().markLiveExpansionCandidate('$live'));
    expect(fold().props.collapseMode).toBe('initially-expanded');
    expect(expanded()).toBe(true);
    // The real fold consumed the first flag. A placement render must see that change.
    tilePlacement.start = 200;
    update();
    expect(fold().props.collapseMode).toBe('default');
    act(() => feature().markLiveExpansionCandidate('$live'));
    expect(fold().props.collapseMode).toBe('initially-expanded');
    tilePlacement.start = 300;
    update();
    expect(fold().props.collapseMode).toBe('default');
    expect(expanded()).toBe(true);
  });

  it('shares one surface only across consecutive ordinary files and suppresses auto-preview within the send', async () => {
    settingsState.mediaAutoLoad = true;
    const names = ['tracks.zip', 'map.pdf', 'notes.txt', 'markers.xlsx', 'readme.docx'];
    const members = names.map(
      (name, index) =>
        makeEvent(`$file${index}`, {
          content: { msgtype: 'm.file', body: name, url: `mxc://example.org/${index}` },
        }) as unknown as MatrixEvent
    );
    const [anchor, ...rest] = members;
    const unrelated = makeEvent('$unrelated', {
      content: { msgtype: 'm.file', body: 'unrelated.zip', url: 'mxc://example.org/other' },
    }) as unknown as MatrixEvent;
    const { renderer } = await mountFeature(
      [rowFor(anchor!), rowFor(unrelated, 1)],
      undefined,
      undefined,
      {
        attachmentSends: {
          byAnchor: new Map([['$file0', { anchor: anchor!, caption: undefined, members }]]),
          hiddenEventIds: new Set(rest.map((event) => event.getId()!)),
          anchorByTail: new Map([['$file4', '$file0']]),
        },
      }
    );
    const surfaces = renderer.root.findAll(
      (node) => node.type === 'div' && 'data-attachment-file-group' in node.props
    );
    expect(
      surfaces.map((surface) =>
        surface
          .findAllByType(RenderMessageContent)
          .filter((body) => body.props.withinFileGroup)
          .map((body) => body.props.eventId)
      )
    ).toEqual([
      ['$file0', '$file1'],
      ['$file3', '$file4'],
    ]);
    expect(
      renderedContent(renderer).map(({ props }) => [props.eventId, props.autoPreview])
    ).toEqual([...members.map((event) => [event.getId(), false]), ['$unrelated', true]]);
  });

  it.each(['room', 'thread'])(
    'counts the readable file under an encrypted replacement in the %s timeline',
    async (surface) => {
      settingsState.mediaAutoLoad = true;
      const files = ['notes.md', 'metrics.csv'].map(
        (name, i) =>
          new MatrixEvent({
            event_id: `$file${i}`,
            type: 'm.room.message',
            sender: '@alice:example.org',
            room_id: '!room:example.org',
            origin_server_ts: 1_700_000_000_000 + i * 1000,
            content: { msgtype: 'm.file', body: name, url: `mxc://example.org/${i}` },
          })
      );
      files[0]!.makeReplaced(
        new MatrixEvent({
          ...files[0]!.event,
          event_id: '$unreadable-edit',
          type: 'm.room.encrypted',
          content: {
            ciphertext: 'sample',
            'm.relates_to': { rel_type: 'm.replace', event_id: '$file0' },
          },
        })
      );
      expect(files[0]!.getContent()).toEqual({});

      const actual = await vi.importActual<typeof roomEdits>('../../matrix/room');
      const edited = vi
        .spyOn(roomEdits, 'getEditedEvent')
        .mockImplementation(actual.getEditedEvent);
      const content = vi
        .spyOn(roomEdits, 'getLatestMessageContent')
        .mockImplementation(actual.getLatestMessageContent);
      try {
        const { renderer } = await mountFeature(
          files.map((file, index) => rowFor(file, index)),
          surface === 'thread' ? '$root' : undefined,
          undefined,
          { tilePlacement: { start: 0 } }
        );
        expect(
          renderedContent(renderer).map(({ props }) => [
            props.eventId,
            props.msgType,
            props.autoPreview,
          ])
        ).toEqual([
          ['$file0', 'm.file', false],
          ['$file1', 'm.file', false],
        ]);
      } finally {
        edited.mockRestore();
        content.mockRestore();
      }
    }
  );

  it('updates a mounted send with one visible file when a standalone attachment joins its author group', async () => {
    settingsState.mediaAutoLoad = true;
    function CaptionPaste() {
      return <span data-paste-auto-preview={useContext(PasteAttachmentsContext)?.autoPreview} />;
    }
    messageContentMock.render = (id) => id === '$caption' && <CaptionPaste />;
    const notes = makeEvent('$notes', {
      content: { msgtype: 'm.file', body: 'notes.md', url: 'mxc://example.org/notes' },
      ts: 1_700_000_000_000,
    }) as unknown as MatrixEvent;
    const caption = makeEvent('$caption', {
      content: { msgtype: 'm.text', body: 'Sample notes' },
      ts: notes.getTs(),
    }) as unknown as MatrixEvent;
    const metrics = makeEvent('$metrics', {
      content: { msgtype: 'm.file', body: 'metrics.csv', url: 'mxc://example.org/metrics' },
      ts: notes.getTs() + 1000,
    }) as unknown as MatrixEvent;
    const paste = makeEvent('$paste', {
      content: { msgtype: 'm.file', body: 'paste.txt', url: 'mxc://example.org/paste' },
      ts: notes.getTs(),
    }) as unknown as MatrixEvent;
    const rows = [rowFor(notes), rowFor(paste, 1)];
    const { renderer, update } = await mountFeature(rows, undefined, undefined, {
      tilePlacement: { start: 0 },
      attachmentSends: {
        byAnchor: new Map([
          ['$notes', { anchor: notes, caption, members: [notes, paste, caption] }],
        ]),
        hiddenEventIds: new Set(['$caption', '$paste']),
        anchorByTail: new Map([['$caption', '$notes']]),
      },
      pasteAttachments: {
        hiddenEventIds: new Set(['$paste']),
        byCaption: new Map([
          [
            '$caption',
            new Map([
              [
                'sample',
                {
                  event: paste,
                  attachment: {
                    id: 'sample',
                    fileName: 'paste.txt',
                    mxcUri: 'mxc://example.org/paste',
                    mimeType: 'text/plain',
                  },
                },
              ],
            ]),
          ],
        ]),
      },
    });
    const files = () =>
      renderedContent(renderer)
        .filter(({ props }) => props.msgType === 'm.file')
        .map(({ props }) => [props.eventId, props.autoPreview]);
    expect(files()).toEqual([['$notes', true]]);
    rows.push(rowFor(metrics, 2));
    update();
    expect(files()).toEqual([
      ['$notes', false],
      ['$metrics', false],
    ]);
    expect(renderer.root.findByProps({ 'data-paste-auto-preview': true })).toBeTruthy();
  });

  it.each(['@alice:example.org', '@mindroom_helper:example.org'])(
    'folds grouped captions and wires the draft for the owned caption (%s)',
    async (sender) => {
      const anchor = makeEvent('$file', {
        sender,
        content: { msgtype: 'm.file', body: 'notes.txt', url: 'mxc://example.org/notes' },
      }) as unknown as MatrixEvent;
      const caption = makeEvent('$caption', {
        sender,
        content: { msgtype: 'm.text', body: 'Harbor survey\n'.repeat(100) },
      }) as unknown as MatrixEvent;
      const { feature, renderer, update } = await mountFeature(
        [rowFor(anchor)],
        '$root',
        undefined,
        {
          attachmentSends: {
            byAnchor: new Map([['$file', { anchor, caption, members: [anchor, caption] }]]),
            hiddenEventIds: new Set(['$caption']),
            anchorByTail: new Map([['$caption', '$file']]),
          },
        }
      );
      const fold = () => renderer.root.find((node) => node.props.expansionKey === '$caption');
      if (sender.startsWith('@mindroom_')) {
        expect(fold().props.collapseMode).toBe('always-expanded');
        return;
      }
      expect(fold().props.collapseMode).toBe('default');
      act(() => feature().markLiveExpansionCandidate('$caption'));
      expect(fold().props.collapseMode).toBe('initially-expanded');
      expect(feature().isLiveExpansionCandidate('$caption')).toBe(false);
      update();
      expect(fold().props.collapseMode).toBe('default');

      const { Message } = await import('../../messages/Message');
      const { MessageEditor } = await import('../../messages/edit/MessageEditor');
      const row = () => renderer.root.findByType(Message);
      // Exercise the draft handoff, not the edit action in the mocked row.
      await act(() => row().props.onEditId('$caption'));
      const editor = renderer.root.findByType(MessageEditor);
      expect(editor.props.mEvent).toBe(caption);
      expect(editor.props.draft).toBeDefined();
      expect(editor.props.draft).toBe(row().props.editDraft);
      await act(() => editor.props.draft.onDone());
      expect(renderer.root.findAllByType(MessageEditor)).toHaveLength(0);
      expect(fold().props.collapseMode).toBe('default');
    }
  );

  it.each(['native', 'related'])(
    'quotes a grouped %s part only when another message separates it from the reply',
    async (kind) => {
      const related = kind === 'related';
      const key = 'org.example.source_id';
      const room = new Room(
        '!room:example.org',
        createClient({ baseUrl: 'https://example.org' }),
        '@viewer:example.org'
      );
      const events = ['$anchor', '$part', '$first', '$aside', '$later'].map((id, index) => {
        const isReply = id === '$first' || id === '$later';
        const media = index === (related ? 1 : 0);
        return new MatrixEvent({
          event_id: id,
          type: MessageEvent.RoomMessage,
          room_id: room.roomId,
          sender: '@reader:example.org',
          origin_server_ts: Date.UTC(2026, 5, 1, 12, 0, related && index < 2 ? 0 : index),
          content: {
            msgtype: media ? 'm.file' : 'm.text',
            body: media ? 'harbor.txt' : id,
            ...(media && { url: 'mxc://example.org/harbor' }),
            ...(index < 2 &&
              (related
                ? { [key]: 'send' }
                : {
                    [SUBMISSION_CONTENT_KEY]: {
                      id: 'send',
                      version: 2,
                      more: index === 0,
                      index,
                      total: 2,
                      role: media ? 'attachment' : 'caption',
                    },
                  })),
            'm.relates_to': {
              rel_type: 'm.thread',
              event_id: '$root',
              is_falling_back: !isReply,
              ...(isReply && { 'm.in_reply_to': { event_id: '$part' } }),
            },
          },
        });
      });
      const { renderer } = await mountFeature(
        events.map((event, index) => rowFor(event, index)),
        '$root',
        undefined,
        {
          tilePlacement: { start: 0 },
          attachmentSends: attachmentSendRows({
            room,
            rows: events,
            relatedAttachments: related ? { keys: [key] } : undefined,
          }),
        }
      );
      const reply = (id: string) =>
        renderer.root.findByProps({ 'data-message-id': id }).props.reply;
      expect(renderer.root.findAllByProps({ 'data-message-id': '$part' })).toHaveLength(0);
      expect(reply('$later')?.props.replyEventId).toBe('$part');
      expect(reply('$first')).toBeUndefined();
    }
  );

  it.each([
    { sender: '@mindroom_agent:example.org', liveIds: ['$caption'] },
    { sender: '@member:example.org', liveIds: [] },
  ])(
    'uses the live renderer only for a trusted related caption ($sender)',
    async ({ sender, liveIds }) => {
      const room = new Room(
        '!room:example.org',
        createClient({ baseUrl: 'https://example.org' }),
        '@viewer:example.org'
      );
      const key = 'org.example.source_id';
      const rows = [
        { msgtype: 'm.text', body: 'Draft', 'io.mindroom.stream_status': 'streaming' },
        { msgtype: 'm.file', body: 'notes.txt', url: 'mxc://example.org/file' },
      ].map(
        (content, index) =>
          new MatrixEvent({
            event_id: index === 0 ? '$caption' : '$file',
            type: MessageEvent.RoomMessage,
            room_id: room.roomId,
            sender,
            origin_server_ts: 1000,
            content: { ...content, [key]: 'send' },
          })
      );
      const sends = attachmentSendRows({ room, rows, relatedAttachments: { keys: [key] } });
      expect(sends.hiddenEventIds.has('$file')).toBe(true);
      const { renderer } = await mountFeature([rowFor(rows[0]!)], undefined, undefined, {
        room,
        attachmentSends: sends,
      });
      expect(
        renderer.root.findAllByType(LiveReplyMessageContent).map(({ props }) => props.eventId)
      ).toEqual(liveIds);
      expect(
        renderedContent(renderer).find(({ props }) => props.eventId === '$file')?.props
      ).toMatchObject({ groupedAttachment: true });
    }
  );

  it.each([false, true])(
    'decorates the grouped caption, not its file anchor (encrypted: %s)',
    async (sealed) => {
      const room = new Room(
        '!room:example.org',
        createClient({ baseUrl: 'https://example.org' }),
        '@viewer:example.org'
      );
      const sender = '@mindroom_agent:example.org';
      const message = async (id: string, content: Record<string, unknown>, ts = 1) => {
        if (sealed) {
          const event = encryptedEvent(id, { 'm.relates_to': content['m.relates_to'] }, sender);
          event.event.origin_server_ts = ts;
          await event.attemptDecryption({
            decryptEvent: async () => ({
              clearEvent: {
                type: 'm.room.message',
                content: {
                  ...content,
                  'io.mindroom.event_nonce': Buffer.alloc(32, id === '$file' ? 9 : ts).toString(
                    'base64url'
                  ),
                },
              },
            }),
          } as Pick<CryptoBackend, 'decryptEvent'> as CryptoBackend);
          return event;
        }
        return new MatrixEvent({
          event_id: id,
          type: MessageEvent.RoomMessage,
          room_id: room.roomId,
          sender,
          origin_server_ts: ts,
          content,
        });
      };
      const file = await message('$file', {
        msgtype: 'm.file',
        body: 'guide.pdf',
        url: 'mxc://example.org/guide',
      });
      const caption = await message('$caption', { msgtype: 'm.text', body: 'Reading guide' });
      const replacement = (id: string, body: string) =>
        message(
          id,
          {
            msgtype: 'm.text',
            body: `* ${body}`,
            'm.relates_to': { rel_type: 'm.replace', event_id: '$caption' },
            'm.new_content': { msgtype: 'm.text', body },
          },
          2
        );
      const memberEdits: MatrixEvent[] = [];
      const relations = vi
        .spyOn(room.getUnfilteredTimelineSet().relations, 'getChildEventsForEvent')
        .mockImplementation((id, relType) =>
          id === '$caption' && relType === 'm.replace'
            ? ({ getRelations: () => memberEdits } as unknown as Relations)
            : undefined
        );
      const actual = await vi.importActual<typeof roomEdits>('../../matrix/room');
      const resolveEdit = vi
        .spyOn(roomEdits, 'getEditedEvent')
        .mockImplementation(actual.getEditedEvent);
      const resolveContent = vi
        .spyOn(roomEdits, 'getLatestMessageContent')
        .mockImplementation(actual.getLatestMessageContent);
      messageContentMock.render = (id, props) =>
        id === '$caption' ? (
          <ClientConfigProvider value={{}}>
            <ReplyBody {...props} />
          </ClientConfigProvider>
        ) : null;
      decorateAnswer.mockClear();
      const conversation = { latestEventId: '$file', isLatestInConversation: false };
      const lookup = vi.fn(() => conversation);
      const expectCaption = async (body: string, effectiveEventId: string, proof: string) => {
        if (sealed)
          await vi.waitFor(async () => {
            await act(async () => {});
            expect(decorateAnswer.mock.lastCall?.[0].event.revisionProof).toBe(proof);
          });
        const props = decorateAnswer.mock.lastCall?.[0];
        expect(props?.event.content.body).toBe(body);
        expect(props?.event.eventId).toBe('$caption');
        expect(props?.event.effectiveEventId).toBe(effectiveEventId);
        expect(props?.conversation).toEqual(conversation);
      };
      vi.stubGlobal('crypto', webcrypto);
      try {
        const { renderer, update } = await mountFeature([rowFor(file)], undefined, undefined, {
          room,
          messageConversation: lookup,
          attachmentSends: {
            byAnchor: new Map([['$file', { anchor: file, caption, members: [file, caption] }]]),
            hiddenEventIds: new Set(['$caption']),
            anchorByTail: new Map([['$caption', '$file']]),
          },
        });
        expect(lookup).toHaveBeenCalledWith(caption, '$caption');
        await expectCaption(
          'Reading guide',
          '$caption',
          'rP7BJMMTk83nbE8laOTnD1Z3QtdHB26-juph0mqjVE0'
        );

        const earlier = await replacement('$edit-a', 'Earlier caption');
        caption.setUnsigned({ 'm.relations': { 'm.replace': earlier.event } });
        if (sealed) caption.makeReplaced(earlier);
        memberEdits.push(await replacement('$edit-b', 'Updated caption'));
        update();
        await expectCaption(
          'Updated caption',
          '$edit-b',
          'XKb19ZSfGnvaps13GozmBvaPT5vz-WpcBFRGScZ3aUE'
        );

        const fileContent = renderedContent(renderer).find(
          ({ props }) => props.eventId === '$file'
        );
        expect(fileContent?.props).toMatchObject({ groupedAttachment: true, msgType: 'm.file' });
        expect(fileContent?.props.messageConversation).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
        resolveEdit.mockRestore();
        resolveContent.mockRestore();
        relations.mockRestore();
      }
    }
  );

  it('uses a block fold for text-anchored related attachments', async () => {
    const room = new Room(
      '!room:example.org',
      createClient({ baseUrl: 'https://example.org' }),
      '@viewer:example.org'
    );
    const key = 'org.example.source_id';
    const relatedMessage = (id: string, content: Record<string, string>) =>
      new MatrixEvent({
        event_id: id,
        type: MessageEvent.RoomMessage,
        room_id: room.roomId,
        sender: '@member:example.org',
        origin_server_ts: 1000,
        content: { ...content, [key]: 'send' },
      });
    const caption = relatedMessage('$caption', { msgtype: 'm.text', body: 'Notes' });
    const file = relatedMessage('$file', {
      msgtype: 'm.file',
      body: 'notes.txt',
      url: 'mxc://example.org/file',
    });
    const anchorRow = rowFor(caption);
    const { renderer: grouped } = await mountFeature([anchorRow], undefined, undefined, {
      room,
      attachmentSends: attachmentSendRows({
        room,
        rows: [caption, file],
        relatedAttachments: { keys: [key] },
      }),
    });
    expect(grouped.root.findAllByProps({ 'data-message-fold': 'block' })).toHaveLength(1);

    const { renderer: standalone } = await mountFeature([anchorRow], undefined, undefined, {
      room,
    });
    expect(standalone.root.findAllByProps({ 'data-message-fold': 'text' })).toHaveLength(1);
  });

  it('refreshes a mounted tile when its room state supplies a sender profile', async () => {
    // Keep the room state construction and sender profile update in the same millisecond.
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const state = new RoomState('!room:example.org');
      const sender = '@reader:example.org';
      const event = makeEvent('$message', { sender }) as unknown as MatrixEvent;
      const room = Object.assign(makeRoom(), {
        currentState: state,
        getMember: (userId: string) => state.getMember(userId),
      }) as unknown as Room;
      const tilePlacement = { start: 0 };
      const { renderer, update } = await mountFeature([rowFor(event)], undefined, undefined, {
        room,
        tilePlacement,
      });
      const message = () => renderedContent(renderer)[0]!;
      const originalContent = message().props.getContent;
      tilePlacement.start = 100;
      update();
      expect(message().props.getContent).toBe(originalContent);
      expect(message().props.displayName).toBe(sender);

      state.setStateEvents([
        new MatrixEvent({
          event_id: '$member',
          type: 'm.room.member',
          room_id: room.roomId,
          state_key: sender,
          sender,
          content: { membership: 'join', displayname: 'Reader' },
        }),
      ]);
      tilePlacement.start = 200;
      update();
      expect(message().props.displayName).toBe('Reader');
    } finally {
      now.mockRestore();
    }
  });

  it('places approval history once for message, approval fallback and decrypted approval rows', async () => {
    const { ApprovalHistory } = await import('../../approvals/ThreadApprovalControls');
    const message = makeEvent('$message') as unknown as MatrixEvent;
    const approval = makeEvent('$approval', {
      type: MINDROOM_TOOL_APPROVAL_EVENT,
    }) as unknown as MatrixEvent;
    const encrypted = new MatrixEvent({
      event_id: '$encrypted-approval',
      type: MessageEvent.RoomMessageEncrypted,
      content: {},
    });
    const events = [message, approval, encrypted];
    const { renderer, data, update } = await mountFeature(
      events.map((event, index) => rowFor(event, index))
    );
    data.approvalTimeline.historyByResponseId.set('$message', [{ eventId: '$history-message' }]);
    data.approvalTimeline.fallbackGroupsByEventId.set('$approval', [
      { eventId: '$history-approval' },
    ]);
    data.approvalTimeline.fallbackGroupsByEventId.set('$encrypted-approval', [
      { eventId: '$history-encrypted' },
    ]);
    update();
    await act(async () => {
      await encrypted.attemptDecryption({
        decryptEvent: async () => ({
          clearEvent: {
            type: MINDROOM_TOOL_APPROVAL_EVENT,
            content: { approval_id: 'approval-1' },
          },
        }),
      } as unknown as Parameters<MatrixEvent['attemptDecryption']>[0]);
    });
    expect(
      renderer.root
        .findAllByType(ApprovalHistory)
        .flatMap((node) => node.props.records.map((record: { eventId: string }) => record.eventId))
    ).toEqual(['$history-message', '$history-approval', '$history-encrypted']);
  });

  it('shows no pending row, draws the decrypted message once, and cleans up listeners', async () => {
    const attempt = mockCrypto();
    const event = encryptedEvent('$encrypted');
    const rows = [rowFor(event)];
    const { renderer, update } = await mountFeature(rows);
    expect(renderedContent(renderer)).toHaveLength(0);
    expect(event.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
    expect(matrixClientMock.decryptEventIfNeeded).toHaveBeenCalledExactlyOnceWith(event);

    const content = { body: 'Now decrypted', msgtype: 'm.text' };
    await act(async () => {
      attempt.resolve({ clearEvent: { type: MessageEvent.RoomMessage, content } });
      await event.getDecryptionPromise();
    });
    const visible = renderedContent(renderer);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.props).toMatchObject({
      eventType: MessageEvent.RoomMessage,
      msgType: 'm.text',
    });
    expect(visible[0]!.props.getContent()).toEqual(content);

    mockCrypto();
    const replacement = encryptedEvent('$encrypted');
    rows[0] = rowFor(replacement);
    update();
    expect(event.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
    expect(replacement.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
    act(() => renderer.unmount());
    expect(replacement.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
  });

  it.each(['m.reaction', 'example.nonrow'])(
    'never draws an encrypted non-row event (%s)',
    async (type) => {
      const attempt = mockCrypto();
      const event = encryptedEvent('$nonrow');
      const started = event.attemptDecryption(attempt.backend);
      const { renderer } = await mountFeature([rowFor(event)]);
      expect(renderedContent(renderer)).toHaveLength(0);
      expect(matrixClientMock.decryptEventIfNeeded).not.toHaveBeenCalled();
      await act(async () => {
        attempt.resolve({ clearEvent: { type, content: { msgtype: 'm.text' } } });
        await started;
      });
      expect(renderedContent(renderer)).toHaveLength(0);
    }
  );

  it('shows the decryption warning on failure and keeps it while a retry runs', async () => {
    const attempt = mockCrypto();
    const event = encryptedEvent('$missing-key');
    const { renderer, update } = await mountFeature([rowFor(event)]);
    expect(renderedContent(renderer)).toHaveLength(0);
    await act(async () => {
      attempt.reject(new Error('Missing key'));
      await event.getDecryptionPromise();
    });
    expect(renderedContent(renderer).map((node) => node.props.msgType)).toEqual([
      'm.bad.encrypted',
    ]);

    const retry = mockCrypto();
    const retrying = event.attemptDecryption(retry.backend, { isRetry: true });
    update();
    expect(renderedContent(renderer).map((node) => node.props.msgType)).toEqual([
      'm.bad.encrypted',
    ]);
    await act(async () => {
      retry.resolve({
        clearEvent: { type: MessageEvent.RoomMessage, content: { msgtype: 'm.text' } },
      });
      await retrying;
    });
    expect(renderedContent(renderer).map((node) => node.props.msgType)).toEqual(['m.text']);
  });

  it('keeps the existing encrypted fallback when crypto is unavailable', async () => {
    const { renderer } = await mountFeature([rowFor(encryptedEvent('$no-crypto'))]);
    const visible = renderedContent(renderer);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.props).toMatchObject({
      eventType: MessageEvent.RoomMessageEncrypted,
      msgType: '',
    });
    expect(matrixClientMock.decryptEventIfNeeded).not.toHaveBeenCalled();
  });

  it("listens for the decryption of a row's pending edits, and of those of the quiet markers beside it, until it unmounts", async () => {
    const withPendingEdit = (event: MatrixEvent, edit: MatrixEvent) =>
      Object.assign(event, { __pendingEdits: [edit] });
    const messageEdit = encryptedEvent('$message-edit');
    const summaryEdit = encryptedEvent('$summary-edit');
    const laterSummaryEdit = encryptedEvent('$later-summary-edit');
    const message = withPendingEdit(
      makeEvent('$message', { threadRootId: '$thread' }) as unknown as MatrixEvent,
      messageEdit
    );
    const summary = withPendingEdit(summaryEvent('$summary'), summaryEdit);
    const laterSummary = withPendingEdit(summaryEvent('$later-summary'), laterSummaryEdit);
    const rows = [rowFor(message), { ...rowFor(summary, 1), quietRun: [rowFor(laterSummary, 2)] }];
    const { renderer, data, update } = await mountFeature(rows, '$thread');
    ['$summary', '$later-summary'].forEach((id) =>
      data.threadSummaryTimeline.markersByEventId.set(id, { first: false })
    );
    update();
    // Both summaries show as markers on one row.
    expect(summaryMarkers(renderer)).toHaveLength(2);
    const watched = () =>
      [messageEdit, summaryEdit, laterSummaryEdit].map((edit) =>
        edit.listenerCount(MatrixEventEvent.Decrypted)
      );
    expect(watched()).toEqual([1, 1, 1]);
    act(() => renderer.unmount());
    expect(watched()).toEqual([0, 0, 0]);
  });

  it('leaves the failed root of an open thread to the thread footer', async () => {
    const { FailedSendActions } = await import('../../messages/FailedSendActions');
    const [root, reply] = ['~root', '~reply'].map((id) => {
      const event = makeEvent(id, { content: { body: id } }) as unknown as MatrixEvent;
      event.status = EventStatus.NOT_SENT;
      return event;
    });
    const { renderer } = await mountFeature([rowFor(root!), rowFor(reply!, 1, '~root')], '~root');

    expect(renderer.root.findAllByType(FailedSendActions).map((node) => node.props.event)).toEqual([
      reply,
    ]);
  });

  it.each([
    { view: 'room', threadId: undefined, related: true },
    { view: 'thread reply', threadId: '$thread', related: true },
    { view: 'open root', threadId: '$anchor', related: true },
    { view: 'native caption', threadId: undefined, related: false },
  ])('shows one failed grouped edit action in $view', async ({ threadId, related }) => {
    const { FailedSendActions } = await import('../../messages/FailedSendActions');
    const failedEdit = Object.assign(
      makeEvent('~edit', { content: { body: 'Revised caption', msgtype: 'm.text' } }),
      { status: EventStatus.NOT_SENT }
    ) as unknown as MatrixEvent;
    const threadRootId = threadId === '$thread' ? threadId : undefined;
    const file = makeEvent(related ? '$file' : '$anchor', {
      threadRootId,
      content: { body: 'Photo', msgtype: 'm.image', url: 'mxc://example.org/photo' },
    }) as unknown as MatrixEvent;
    const caption = Object.assign(
      makeEvent(related ? '$anchor' : '$caption', {
        threadRootId,
        content: { body: 'Caption', msgtype: 'm.text' },
      }),
      { __editedEvent: failedEdit }
    ) as unknown as MatrixEvent;
    const anchor = related ? caption : file;
    const members = related ? [caption, file] : [file, caption];
    const { renderer } = await mountFeature([rowFor(anchor)], threadId, undefined, {
      attachmentSends: {
        byAnchor: new Map([['$anchor', { anchor, caption, members }]]),
        anchorByTail: new Map([[members[1]!.getId()!, '$anchor']]),
        hiddenEventIds: new Set([members[1]!.getId()!]),
      },
    });

    expect(renderer.root.findAllByType(FailedSendActions).map(({ props }) => props.event)).toEqual([
      failedEdit,
    ]);
  });

  it('resolves edits on mutable events again when the feature rerenders', async () => {
    const event = makeEvent('$mutable', {
      content: { body: 'First', msgtype: 'm.text' },
    }) as unknown as MatrixEvent;
    const { renderer, update } = await mountFeature([rowFor(event)]);
    event.getContent = (() => ({
      body: 'Stream update',
      msgtype: 'm.text',
    })) as MatrixEvent['getContent'];
    update();
    const message = renderer.root.findByProps({ 'data-message-id': '$mutable' });
    expect(message.props.resolvedMessageContent.body).toBe('Stream update');
    expect(
      renderer.root.findAll((node) => node.props.getContent?.().body === 'Stream update').length
    ).toBeGreaterThan(0);
  });

  it("gives an agent reply's header when it started and when its stream finished", async () => {
    const reply = makeEvent('$reply', {
      sender: '@mindroom_code:example.org',
      ts: 1_000,
      content: { msgtype: 'm.text', body: '…', 'io.mindroom.stream_status': 'pending' },
    }) as unknown as MatrixEvent;
    const finished = makeEvent('$finished', {
      sender: '@mindroom_code:example.org',
      ts: 2_000,
      content: { msgtype: 'm.text', body: 'Hi', 'io.mindroom.stream_status': 'pending' },
    }) as unknown as MatrixEvent;
    Object.assign(finished, {
      __editedEvent: makeEvent('$finish', {
        sender: '@mindroom_code:example.org',
        ts: 434_000,
        content: {
          'm.new_content': { msgtype: 'm.text', body: 'Done', 'io.mindroom.stream_status': 'done' },
        },
      }),
    });
    const person = makeEvent('$person', { ts: 3_000 }) as unknown as MatrixEvent;
    // A person's messages that carry stream statuses, active and finished by an edit, are not
    // agent replies.
    const personStreaming = makeEvent('$person-streaming', {
      ts: 4_000,
      content: { msgtype: 'm.text', body: '…', 'io.mindroom.stream_status': 'streaming' },
    }) as unknown as MatrixEvent;
    const personFinished = makeEvent('$person-finished', {
      ts: 5_000,
      content: { msgtype: 'm.text', body: 'Hi', 'io.mindroom.stream_status': 'pending' },
    }) as unknown as MatrixEvent;
    Object.assign(personFinished, {
      __editedEvent: makeEvent('$person-finish', {
        ts: 9_000,
        content: {
          'm.new_content': { msgtype: 'm.text', body: 'Done', 'io.mindroom.stream_status': 'done' },
        },
      }),
    });
    const { renderer } = await mountFeature([
      rowFor(reply),
      rowFor(finished, 1),
      rowFor(person, 2),
      rowFor(personStreaming, 3),
      rowFor(personFinished, 4),
    ]);

    const timingOf = (eventId: string) =>
      renderer.root.findByProps({ 'data-message-id': eventId }).props.replyTiming;
    expect(timingOf('$reply')).toEqual({ startTs: 1_000, streaming: true, revisionTs: 1_000 });
    expect(timingOf('$finished')).toEqual({ startTs: 2_000, endTs: 434_000, streaming: false });
    expect(timingOf('$person')).toBeUndefined();
    expect(timingOf('$person-streaming')).toBeUndefined();
    expect(timingOf('$person-finished')).toBeUndefined();
  });

  it('shrinks a summary in an open thread to a marker carrying its plan', async () => {
    const event = summaryEvent('$summary');
    const { renderer, data, update, room } = await mountFeature([rowFor(event)], '$thread');
    data.threadSummaryTimeline.markersByEventId.set('$summary', {
      first: false,
      previousSummaryText: 'Push bug',
    });
    update();

    const [marker] = summaryMarkers(renderer);
    expect(marker!.props.summaryInfo.summaryText).toBe('Fixing token refresh');
    expect(marker!.props.plan).toEqual({ first: false, previousSummaryText: 'Push bug' });
    expect(renderedContent(renderer)).toHaveLength(0);

    // Its settings button opens the room's settings on the MindRoom page.
    (marker!.props.onOpenSettings as () => void)();
    expect(openRoomSettings).toHaveBeenCalledWith(room().roomId, RoomSettingsPage.MindroomPage);
  });

  it("shows an agent's snooze-ended message in an open thread as a marker row", async () => {
    const { Message } = await import('../../messages/Message');
    const { SnoozeEndedMarker } = await import('../../messages/SnoozeEndedMarker');
    const event = snoozeEndedEvent('$wake', '@mindroom_router:example.org');
    const { renderer } = await mountFeature([rowFor(event)], '$thread');

    const marker = renderer.root.findByType(SnoozeEndedMarker);
    expect(marker.props.note).toBe('check CI');
    // No message chrome: no avatar, sender name or toolbar.
    expect(renderer.root.findAllByType(Message)).toHaveLength(0);
    expect(renderedContent(renderer)).toHaveLength(0);
  });

  it("keeps a person's message with the snooze-ended key as a normal message", async () => {
    const { Message } = await import('../../messages/Message');
    const { SnoozeEndedMarker } = await import('../../messages/SnoozeEndedMarker');
    const event = snoozeEndedEvent('$fake', '@bob:example.org');
    const { renderer } = await mountFeature([rowFor(event)], '$thread');

    expect(renderer.root.findAllByType(Message)).toHaveLength(1);
    expect(renderedContent(renderer)).toHaveLength(1);
    expect(renderer.root.findAllByType(SnoozeEndedMarker)).toHaveLength(0);
  });

  it("shows an agent's skill review notice in an open thread as a marker row", async () => {
    const { Message } = await import('../../messages/Message');
    const { SkillReviewMarker } = await import('../../messages/SkillReviewMarker');
    const event = skillReviewEvent('$review', '@mindroom_code:example.org');
    const { renderer } = await mountFeature([rowFor(event)], '$thread');

    const marker = renderer.root.findByType(SkillReviewMarker);
    expect(marker.props.review.changes).toEqual([
      { skill: 'developing-mindroom-chat', action: 'updated' },
    ]);
    expect(renderer.root.findAllByType(Message)).toHaveLength(0);
    expect(renderedContent(renderer)).toHaveLength(0);
  });

  it("keeps a person's message with the skill review key as a normal message", async () => {
    const { SkillReviewMarker } = await import('../../messages/SkillReviewMarker');
    const event = skillReviewEvent('$fake', '@bob:example.org');
    const { renderer } = await mountFeature([rowFor(event)], '$thread');

    expect(renderedContent(renderer)).toHaveLength(1);
    expect(renderer.root.findAllByType(SkillReviewMarker)).toHaveLength(0);
  });

  it("shows an agent's compaction notice in an open thread as a seam row", async () => {
    const { Message } = await import('../../messages/Message');
    const { CompactionNoticeSeam } = await import('../../messages/agent-run/CompactionSeam');
    const event = compactionNoticeEvent('$compacted', '@mindroom_code:example.org');
    const { renderer } = await mountFeature([rowFor(event)], '$thread');

    const seam = renderer.root.findByType(CompactionNoticeSeam);
    expect(seam.props.compaction).toMatchObject({
      phase: 'manual',
      status: 'success',
      startedAt: COMPACTION_SENT,
      beforeTokens: 366_804,
      afterTokens: 6336,
    });
    expect(renderer.root.findAllByType(Message)).toHaveLength(0);
    expect(renderedContent(renderer)).toHaveLength(0);
  });

  it("keeps a person's message with the compaction key as a normal message", async () => {
    const { CompactionNoticeSeam } = await import('../../messages/agent-run/CompactionSeam');
    const event = compactionNoticeEvent('$fake', '@bob:example.org');
    const { renderer } = await mountFeature([rowFor(event)], '$thread');

    expect(renderedContent(renderer)).toHaveLength(1);
    expect(renderer.root.findAllByType(CompactionNoticeSeam)).toHaveLength(0);
  });

  it('counts as a quiet marker for reply quotes exactly the rows it draws as one', async () => {
    const { SkillReviewMarker } = await import('../../messages/SkillReviewMarker');
    const { SnoozeEndedMarker } = await import('../../messages/SnoozeEndedMarker');
    const { CompactionNoticeSeam } = await import('../../messages/agent-run/CompactionSeam');
    // An agent notice that an edit turned into a skill review: only the edit carries the key.
    const edited = makeEvent('$edited', {
      sender: '@mindroom_code:example.org',
      threadRootId: '$thread',
      content: { msgtype: 'm.notice', body: 'Reviewing skills' },
    }) as unknown as MatrixEvent;
    const skillReview = skillReviewEvent('$edit', '@mindroom_code:example.org');
    Object.assign(edited, { __editedEvent: skillReview });
    const events = [
      skillReviewEvent('$review', '@mindroom_code:example.org'),
      skillReviewEvent('$person', '@bob:example.org'),
      snoozeEndedEvent('$wake', '@mindroom_router:example.org'),
      summaryEvent('$unplanned'),
      edited,
      compactionNoticeEvent('$compacted', '@mindroom_code:example.org'),
      compactionNoticeEvent('$person-compacted', '@bob:example.org'),
    ];
    const drawn = (threadId?: string) => {
      const mounted = mountFeature(
        events.map((event, index) => rowFor(event, index)),
        threadId
      );
      return mounted.then(({ renderer, feature, data }) => ({
        markers: [
          ...renderer.root.findAllByType(SkillReviewMarker),
          ...renderer.root.findAllByType(SnoozeEndedMarker),
          ...renderer.root.findAllByType(CompactionNoticeSeam),
        ].length,
        quiet: events.filter((event) =>
          feature().isQuietMarkerRow(event, data as never, {} as EventTimelineSet)
        ),
      }));
    };

    const thread = await drawn('$thread');
    expect(thread.quiet.map((event) => event.getId())).toEqual([
      '$review',
      '$wake',
      '$edited',
      '$compacted',
    ]);
    expect(thread.markers).toBe(4);
    // A room draws these as full messages, so none counts there.
    expect(await drawn()).toEqual({ markers: 0, quiet: [] });
  });

  it("draws a thread's applied model change as a marker row of its own, in the open thread only", async () => {
    const { Message } = await import('../../messages/Message');
    const { ModelChangeMarker } = await import('../../messages/ModelChangeMarker');
    const ack = makeEvent('$ack', {
      sender: '@mindroom_router:example.org',
      threadRootId: '$thread',
      ts: 5_000,
      content: { msgtype: 'm.notice', body: 'This thread now uses invented-swift.' },
    }) as unknown as MatrixEvent;
    // The hidden command, with an edit of it that has not decrypted yet.
    const commandEdit = encryptedEvent('$command-edit');
    const command = Object.assign(encryptedEvent('$command'), { __pendingEdits: [commandEdit] });
    const change = {
      command,
      operation: 'set',
      model: 'invented-swift',
      senderId: '@bob:example.org',
      threadId: '$thread',
      runtimeUserId: '@mindroom_router:example.org',
      runtimeDeviceId: 'DEVICE',
    } as const;
    const planned = {
      hiddenEventIds: new Set(['$command']),
      byMarkerId: new Map([['$ack', change]]),
    };
    const watched = () =>
      [command, commandEdit].map((event) => event.listenerCount(MatrixEventEvent.Decrypted));
    const noSet = {} as EventTimelineSet;

    const thread = await mountFeature([rowFor(ack)], '$thread');
    // The router's reply is a message until the thread's plan pairs it with its command.
    expect(thread.renderer.root.findAllByType(ModelChangeMarker)).toHaveLength(0);
    expect(renderedContent(thread.renderer)).toHaveLength(1);
    thread.data.modelChanges = planned;
    thread.update();
    expect(thread.renderer.root.findByType(ModelChangeMarker).props).toMatchObject({
      change,
      ts: 5_000,
    });
    expect(thread.renderer.root.findAllByType(Message)).toHaveLength(0);
    expect(renderedContent(thread.renderer)).toHaveLength(0);
    expect(thread.feature().isQuietMarkerRow(ack, thread.data as never, noSet)).toBe(true);
    // Its details open under it, so it never shares a row with other markers.
    expect(thread.feature().joinsQuietMarkerRun(ack, thread.data as never, noSet)).toBe(false);
    // The line stands for the command too: an edit of it that decrypts into another message
    // repaints, so the plan gives the command its row back.
    expect(watched()).toEqual([1, 1]);
    act(() => thread.renderer.unmount());
    expect(watched()).toEqual([0, 0]);

    const roomView = await mountFeature([rowFor(ack)]);
    roomView.data.modelChanges = planned;
    roomView.update();
    expect(roomView.renderer.root.findAllByType(ModelChangeMarker)).toHaveLength(0);
    expect(renderedContent(roomView.renderer)).toHaveLength(1);
  });

  it("draws an agent trigger wake as its own quiet marker row in a thread, and ignores a person's lookalike", async () => {
    const { Message } = await import('../../messages/Message');
    const { TriggerWakeMarker } = await import('../../messages/TriggerWakeMarker');
    const reactive = makeEvent('$reactive', {
      sender: '@mindroom_helper:example.org',
      threadRootId: '$thread',
      ts: 7_000,
      content: {
        msgtype: 'm.text',
        body: '@mindroom_helper:example.org Check PR\n\nReactive trigger context: trigger=tr_demo_watch, source=github, kind=pr.opened',
        'com.mindroom.source_kind': 'reactive_trigger',
        'io.mindroom.reactive_trigger.id': 'tr_demo_watch',
      },
    }) as unknown as MatrixEvent;
    const external = makeEvent('$external', {
      sender: '@mindroom_router:example.org',
      threadRootId: '$thread',
      ts: 8_000,
      content: {
        msgtype: 'm.text',
        body: '@mindroom_helper:example.org Deploy done',
        'com.mindroom.source_kind': 'external_trigger',
        'io.mindroom.external_trigger.id': 'deploy-hook',
        'io.mindroom.external_trigger.kind': 'deploy.finished',
      },
    }) as unknown as MatrixEvent;
    const spoof = makeEvent('$spoof', {
      sender: '@bob:example.org',
      threadRootId: '$thread',
      ts: 9_000,
      content: {
        msgtype: 'm.text',
        body: '@mindroom_helper:example.org Spoofed wake',
        'com.mindroom.source_kind': 'reactive_trigger',
        'io.mindroom.reactive_trigger.id': 'tr_spoof',
      },
    }) as unknown as MatrixEvent;
    const noSet = {} as EventTimelineSet;

    const { renderer, feature, data } = await mountFeature(
      [rowFor(reactive, 0), rowFor(external, 1), rowFor(spoof, 2)],
      '$thread'
    );

    const markers = renderer.root.findAllByType(TriggerWakeMarker);
    expect(markers).toHaveLength(2);
    expect(markers[0]?.props).toMatchObject({
      wake: { sourceKind: 'reactive', triggerId: 'tr_demo_watch', kind: 'pr.opened' },
      ts: 7_000,
    });
    expect(markers[1]?.props).toMatchObject({
      wake: { sourceKind: 'external', triggerId: 'deploy-hook', kind: 'deploy.finished' },
      ts: 8_000,
    });
    expect(renderer.root.findAllByType(Message)).toHaveLength(1);
    expect(renderedContent(renderer)).toHaveLength(1);
    expect(feature().isQuietMarkerRow(reactive, data as never, noSet)).toBe(true);
    expect(feature().joinsQuietMarkerRun(reactive, data as never, noSet)).toBe(false);
    expect(feature().isQuietMarkerRow(external, data as never, noSet)).toBe(true);
    expect(feature().joinsQuietMarkerRun(external, data as never, noSet)).toBe(false);
    expect(feature().isQuietMarkerRow(spoof, data as never, noSet)).toBe(false);
  });

  it('keeps a trigger health notice in a full message row rather than a quiet marker', async () => {
    const { Message } = await import('../../messages/Message');
    const notice = makeEvent('$health', {
      sender: '@mindroom_router:example.org',
      threadRootId: '$thread',
      content: {
        msgtype: 'm.notice',
        body: 'Trigger failed',
        'io.mindroom.external_trigger.id': 'daily-check',
        'io.mindroom.external_trigger.kind': 'trigger.heartbeat',
        'io.mindroom.trigger_health': { status: 'failed', trigger_id: 'daily-check' },
      },
    }) as unknown as MatrixEvent;
    const { renderer, feature, data } = await mountFeature([rowFor(notice)], '$thread');
    expect(renderer.root.findAllByType(Message)).toHaveLength(1);
    expect(feature().isQuietMarkerRow(notice, data as never, {} as EventTimelineSet)).toBe(false);
  });

  it("draws an agent todo wake as its own quiet marker row in a thread, and ignores a person's lookalike", async () => {
    const { Message } = await import('../../messages/Message');
    const { TodoPokeMarker } = await import('../../messages/TodoPokeMarker');
    const room = makeRoom();
    room.getMember = ((userId: string) =>
      userId === '@mindroom_maya:example.org' ? { name: 'Maya' } : null) as never;
    const poke = makeEvent('$poke', {
      sender: '@mindroom_maya:example.org',
      threadRootId: '$thread',
      ts: 10_000,
      content: {
        msgtype: 'm.text',
        body: '@mindroom_maya:example.org **1 todo ready**',
        'com.mindroom.hook_source': 'todo_poke',
        'io.mindroom.todo_poke': {
          version: 1,
          assigned_agent: 'maya',
          total_count: 1,
          items: [
            { id: 'a4f19c20', title: 'Publish API changelog for v2.4 release', priority: 'medium' },
          ],
        },
      },
    }) as unknown as MatrixEvent;
    const spoof = makeEvent('$spoof-poke', {
      sender: '@bob:example.org',
      threadRootId: '$thread',
      ts: 11_000,
      content: poke.getContent(),
    }) as unknown as MatrixEvent;
    const noSet = {} as EventTimelineSet;

    const { renderer, feature, data } = await mountFeature(
      [rowFor(poke, 0), rowFor(spoof, 1)],
      '$thread',
      undefined,
      { room: room as unknown as Room }
    );

    const markers = renderer.root.findAllByType(TodoPokeMarker);
    expect(markers).toHaveLength(1);
    expect(markers[0]?.props).toMatchObject({
      poke: {
        assignedAgent: 'maya',
        totalCount: 1,
        items: [
          { id: 'a4f19c20', title: 'Publish API changelog for v2.4 release', priority: 'medium' },
        ],
      },
      ts: 10_000,
      senderDisplayName: 'Maya',
    });
    expect(renderer.root.findAllByType(Message)).toHaveLength(1);
    expect(feature().isQuietMarkerRow(poke, data as never, noSet)).toBe(true);
    expect(feature().joinsQuietMarkerRun(poke, data as never, noSet)).toBe(false);
    expect(feature().isQuietMarkerRow(spoof, data as never, noSet)).toBe(false);
  });

  it('keeps the summary card for a summary outside an open thread', async () => {
    const { renderer } = await mountFeature([rowFor(summaryEvent('$summary'))]);

    expect(summaryMarkers(renderer)).toHaveLength(0);
    expect(renderedContent(renderer)).toHaveLength(1);
  });

  it('sets canReplyInThread to true in the room timeline and false inside a thread', async () => {
    const { Message } = await import('../../messages/Message');
    const event = makeEvent('$msg', {
      content: { msgtype: 'm.text', body: 'Hello' },
    }) as unknown as MatrixEvent;

    const inRoom = await mountFeature([rowFor(event)]);
    expect(inRoom.renderer.root.findByType(Message).props.canReplyInThread).toBe(true);

    const inThread = await mountFeature([rowFor(event)], '$thread');
    expect(inThread.renderer.root.findByType(Message).props.canReplyInThread).toBe(false);
  });
});

describe("a fork's rows of its parent thread", () => {
  const AGENT = '@mindroom_research:example.org';
  /** A message of the parent thread `$parent`, shown in the fork `$fork` before its own. */
  const parentMessage = (id: string, opts: Parameters<typeof makeEvent>[1] = {}) =>
    makeEvent(id, { threadRootId: '$parent', ...opts }) as unknown as MatrixEvent;
  // The fork's root before the SDK knows its thread: no thread ID of its own yet.
  const forkRoot = () => makeEvent('$fork') as unknown as MatrixEvent;
  // The parent's root, copied from the cache: it does not know it starts a thread.
  const parentRoot = () => makeEvent('$parent') as unknown as MatrixEvent;
  const forkReply = () => makeEvent('$r1', { threadRootId: '$fork' }) as unknown as MatrixEvent;

  it('offers no reply, reaction, edit, delete or pin, and opens the message in its thread', async () => {
    const { Message } = await import('../../messages/Message');
    const rows = [parentRoot(), parentMessage('$p1'), forkRoot(), forkReply()];
    const { renderer } = await mountFeature(
      rows.map((event, index) => rowFor(event, index)),
      '$fork',
      new Set(['$parent', '$p1'])
    );

    const messages = renderer.root.findAllByType(Message).map((node) => node.props);
    const [first, second, root, reply] = messages;
    [first, second].forEach((prefix) => {
      expect(prefix).toMatchObject({
        canDelete: false,
        canSendReaction: false,
        canPinEvent: false,
      });
      expect(prefix?.onReplyClick).toBeUndefined();
      expect(prefix?.onReactionToggle).toBeUndefined();
      expect(prefix?.onEditId).toBeUndefined();
    });
    [root, reply].forEach((own) => {
      expect(own?.onReplyClick).toBeDefined();
      expect(own?.canSendReaction).toBe(true);
      expect(own?.onOpenInOriginalThread).toBeUndefined();
    });

    act(() => {
      first?.onOpenInOriginalThread();
      second?.onOpenInOriginalThread();
    });
    expect(navigateRoomThreadMock.mock.calls).toEqual([
      ['!room:example.org', '$parent', '$parent', { preserveOverviewOrigin: true }],
      ['!room:example.org', '$parent', '$p1', { preserveOverviewOrigin: true }],
    ]);
  });

  it('answers its cards in the parent thread and shows an approval and a question without their buttons', async () => {
    const { Message } = await import('../../messages/Message');
    const approval = parentMessage('$approval', {
      type: MINDROOM_TOOL_APPROVAL_EVENT,
      sender: AGENT,
      content: { tool_name: 'web_search', status: 'pending' },
    });
    const question = parentMessage('$question', {
      sender: AGENT,
      content: {
        msgtype: 'm.text',
        body: 'Which city? React with 1️⃣ Lisbon or 2️⃣ Porto.',
        'io.mindroom.interactive': {
          question_text: 'Which city?',
          options: { '1️⃣': 'Lisbon', '2️⃣': 'Porto' },
        },
      },
    });
    const { renderer } = await mountFeature(
      [rowFor(approval, 0), rowFor(question, 1), rowFor(forkReply(), 2)],
      '$fork',
      new Set(['$approval', '$question'])
    );

    expect(
      renderedContent(renderer).map(({ props }) => [props.eventId, props.threadId, props.readOnly])
    ).toEqual([
      ['$approval', '$parent', true],
      ['$question', '$parent', true],
      ['$r1', '$fork', false],
    ]);
    // A question's options are its reaction chips: in the fork they do not react.
    const chipsCanReact = renderer.root
      .findAllByType(Message)
      .map(({ props }) => props.reactions.props.children[0].props.canSendReaction);
    expect(chipsCanReact).toEqual([false, false, true]);
  });
});

it.each(['thread', 'room'])(
  'marks the cached thread root, not a reply, as a forward source root in the %s view',
  async (view) => {
    const { Message } = await import('../../messages/Message');
    // The SDK does not know either row's thread yet.
    const rows = [makeEvent('$thread'), makeEvent('$reply')] as unknown as MatrixEvent[];
    const { renderer, data, update } = await mountFeature(
      rows.map((event, index) => rowFor(event, index)),
      view === 'thread' ? '$thread' : undefined
    );
    if (view === 'room') {
      data.threadRecordMap.set('$thread', {
        roomId: '!room:example.org',
        threadRootId: '$thread',
        status: { isKnownThreadRoot: true, replyCount: 1, isResolved: false },
        presentation: { replyParticipantIds: [] },
      });
      update();
    }
    expect(
      renderer.root.findAllByType(Message).map(({ props }) => props.sourceIsThreadRoot)
    ).toEqual([true, false]);
  }
);

describe('Fork from here', () => {
  const forkRefs = () => startFork.mock.calls.map(([ref]) => ref as unknown);

  it("forks a thread's message in its own thread, a parent's message in the fork in the parent's", async () => {
    const { Message } = await import('../../messages/Message');
    startFork.mockClear();
    // The parent's root copied from the cache does not know it starts a thread; nor does the
    // fork's root before the SDK has its thread.
    const rows = [
      makeEvent('$parent'),
      makeEvent('$p1', { threadRootId: '$parent' }),
      makeEvent('$fork'),
      makeEvent('$r1', { threadRootId: '$fork' }),
    ] as unknown as MatrixEvent[];
    const { renderer } = await mountFeature(
      rows.map((event, index) => rowFor(event, index)),
      '$fork',
      new Set(['$parent', '$p1'])
    );

    act(() => {
      renderer.root
        .findAllByType(Message)
        .forEach(({ props }) => props.onForkClick?.(props.mEvent.getId()));
    });
    expect(forkRefs()).toEqual([
      { threadId: '$parent', eventId: '$parent' },
      { threadId: '$parent', eventId: '$p1' },
      { threadId: '$fork', eventId: '$fork' },
      { threadId: '$fork', eventId: '$r1' },
    ]);
  });

  it.each([
    { textAnchor: true, threadRootId: '$thread' },
    { textAnchor: true, threadRootId: undefined },
    { textAnchor: false, threadRootId: '$thread' },
    { textAnchor: false, threadRootId: undefined },
  ])('preserves the cutoff and member edit set (%j)', async ({ textAnchor, threadRootId }) => {
    const { Message } = await import('../../messages/Message');
    const room = makeRoom() as unknown as Room;
    const anchorId = threadRootId ? '$answer' : '$thread';
    const fileId = '$z-file';
    const anchor = makeEvent(anchorId, {
      ts: 1,
      threadRootId,
      content: textAnchor
        ? { msgtype: 'm.text', body: 'Caption' }
        : { msgtype: 'm.file', body: 'First file', url: 'mxc://example.org/first' },
    }) as unknown as MatrixEvent;
    // At the same timestamp, the file sorts after both the anchor and an unrelated reply.
    const file = makeEvent(fileId, {
      ts: 1,
      threadRootId,
      content: { msgtype: 'm.file', body: 'Old filename', url: 'mxc://example.org/file' },
    }) as unknown as MatrixEvent;
    const caption = textAnchor ? anchor : undefined;
    const edit = new MatrixEvent({
      event_id: '$edit',
      type: 'm.room.message',
      sender: file.getSender(),
      origin_server_ts: 4,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: fileId },
        'm.new_content': {
          msgtype: 'm.file',
          body: 'Updated filename',
          url: 'mxc://example.org/file',
        },
      },
    });
    const relations = {
      getChildEventsForEvent: (id: string, relation: string) =>
        id === fileId && relation === 'm.replace' ? { getRelations: () => [edit] } : undefined,
    };
    if (threadRootId) {
      vi.spyOn(room, 'getThread').mockReturnValue({
        timelineSet: { relations },
      } as unknown as ReturnType<Room['getThread']>);
    } else {
      Object.assign(room.getUnfilteredTimelineSet(), { relations });
    }
    const actual = await vi.importActual<typeof roomEdits>('../../matrix/room');
    const edited = vi.spyOn(roomEdits, 'getEditedEvent').mockImplementation(actual.getEditedEvent);
    const content = vi
      .spyOn(roomEdits, 'getLatestMessageContent')
      .mockImplementation(actual.getLatestMessageContent);
    try {
      const rows = [rowFor(anchor)];
      if (threadRootId) {
        const middle = makeEvent('$middle', {
          ts: 1,
          threadRootId,
          content: { msgtype: 'm.text', body: 'Unrelated reply' },
        }) as unknown as MatrixEvent;
        rows.push(rowFor(middle, 1));
      }
      const { renderer, feature } = await mountFeature(rows, '$thread', undefined, {
        room,
        attachmentSends: {
          byAnchor: new Map([[anchorId, { anchor, caption, members: [anchor, file] }]]),
          anchorByTail: new Map([[fileId, anchorId]]),
          hiddenEventIds: new Set([fileId]),
        },
      });
      const message = renderer.root.findAllByType(Message)[0]!;
      expect(message.props.firstAttachmentName).toBe(textAnchor ? undefined : 'First file');
      expect(
        renderedContent(renderer)
          .find(({ props }) => props.eventId === fileId)
          ?.props.getContent().body
      ).toBe('Updated filename');
      startFork.mockClear();
      act(() => {
        message.props.onForkClick?.(anchorId);
        message.props.onForkToRoomClick?.(anchorId);
      });
      const targetRoomId = '!destination:example.org';
      const dialogProps = feature().forkToRoomDialog?.props as
        { onSelect: (roomId: string) => void } | undefined;
      act(() => dialogProps?.onSelect(targetRoomId));
      const ref = { threadId: '$thread', eventId: !textAnchor && threadRootId ? fileId : anchorId };
      expect(startFork.mock.calls).toEqual([[ref], [ref, targetRoomId]]);
    } finally {
      edited.mockRestore();
      content.mockRestore();
    }
  });

  it('is offered on messages the server confirmed inside a thread, and nowhere else', async () => {
    const { Message } = await import('../../messages/Message');
    const rows = [
      makeEvent('~!room:example.org:txn-1', { threadRootId: '$thread' }),
      makeEvent('$approval', { threadRootId: '$thread', type: MINDROOM_TOOL_APPROVAL_EVENT }),
    ] as unknown as MatrixEvent[];
    const inThread = await mountFeature(
      rows.map((event, index) => rowFor(event, index)),
      '$thread'
    );
    expect(
      inThread.renderer.root.findAllByType(Message).map(({ props }) => props.onForkClick)
    ).toEqual([undefined, undefined]);

    const inRoom = await mountFeature([rowFor(makeEvent('$m') as unknown as MatrixEvent)]);
    expect(inRoom.renderer.root.findByType(Message).props.onForkClick).toBeUndefined();
  });

  it('is not offered in a room whose agents answer in the room, where a fork stays empty', async () => {
    const { Message } = await import('../../messages/Message');
    const roomMode = {
      currentState: {
        getStateEvents: (type: string) =>
          type === 'io.mindroom.thread_mode' ? { getContent: () => ({ mode: 'room' }) } : null,
      },
    };
    matrixClientMock.getRoom.mockImplementation(() => roomMode as never);
    try {
      const { renderer } = await mountFeature(
        [rowFor(makeEvent('$r1', { threadRootId: '$thread' }) as unknown as MatrixEvent)],
        '$thread'
      );
      expect(renderer.root.findByType(Message).props.onForkClick).toBeUndefined();
    } finally {
      matrixClientMock.getRoom.mockImplementation(() => null);
    }
  });
});

describe('the forks made at a message', () => {
  const forks = [
    { threadId: '$f1', ts: 10 },
    { threadId: '$f2', ts: 20 },
  ];

  it('shows a chip under the fork-point message of the thread, and under no other', async () => {
    forksByPoint.value = new Map([['$p2', forks]]);
    forksByPoint.asked.length = 0;
    const rows = [
      makeEvent('$p1', { threadRootId: '$parent' }),
      makeEvent('$p2', { threadRootId: '$parent' }),
      makeEvent('$p3', { threadRootId: '$parent' }),
    ] as unknown as MatrixEvent[];
    const { renderer } = await mountFeature(
      rows.map((event, index) => rowFor(event, index)),
      '$parent'
    );

    const chips = await forkChips(renderer);
    expect(chips.map((chip) => chip.eventId)).toEqual(['$p2']);
    expect(chips[0]?.props.forks).toBe(forks);
    expect(chips[0]?.props.room).toBeDefined();
    expect(forksByPoint.asked[0]?.[1]).toBe('$parent');
  });

  it("shows none on the rows of a parent shown inside a fork, only on the fork's own", async () => {
    forksByPoint.value = new Map([
      ['$p1', forks],
      ['$r1', [{ threadId: '$g', ts: 30 }]],
    ]);
    const rows = [
      makeEvent('$p1', { threadRootId: '$parent' }),
      makeEvent('$r1', { threadRootId: '$fork' }),
    ] as unknown as MatrixEvent[];
    const { renderer } = await mountFeature(
      rows.map((event, index) => rowFor(event, index)),
      '$fork',
      new Set(['$p1'])
    );

    const chips = await forkChips(renderer);
    expect(chips.map((chip) => chip.eventId)).toEqual(['$r1']);
    expect(chips[0]?.props.forks).toEqual([{ threadId: '$g', ts: 30 }]);
  });

  it('shows none outside a thread', async () => {
    forksByPoint.value = new Map([['$m', forks]]);
    const { renderer } = await mountFeature([rowFor(makeEvent('$m') as unknown as MatrixEvent)]);
    expect(await forkChips(renderer)).toHaveLength(0);
  });
});

describe('cross-room fork prefix rows', () => {
  it('uses per-row eventRoom for display name, Message room, Reply, Open in original thread, sender click, Fork from here, and encryption preview guard', async () => {
    const { Message } = await import('../../messages/Message');
    const sourceRoom = makeRoom({ roomId: '!alpha:example.org' });
    sourceRoom.hasEncryptionStateEvent = () => true;
    sourceRoom.getMember = ((userId: string) =>
      userId === '@alice:example.org' ? { name: 'Alice in Alpha' } : null) as never;

    settingsState.urlPreview = true;
    settingsState.encUrlPreview = false;
    startFork.mockClear();
    navigateRoomThreadMock.mockClear();
    openUserRoomProfileMock.mockClear();

    matrixClientMock.getRoom.mockImplementation(((id: string) =>
      id === '!alpha:example.org' ? sourceRoom : null) as never);

    try {
      const crossPrefixMsg = makeEvent('$p1', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
        replyTo: '$p0',
        content: { msgtype: 'm.text', body: 'Check https://example.com' },
      }) as unknown as MatrixEvent;
      const ownReply = makeEvent('$r1', {
        roomId: '!room:example.org',
        threadRootId: '$fork',
        content: { msgtype: 'm.text', body: 'Own reply https://example.com' },
      }) as unknown as MatrixEvent;

      const { renderer } = await mountFeature(
        [rowFor(crossPrefixMsg, 0), rowFor(ownReply, 1)],
        '$fork',
        new Set(['$p1'])
      );

      const messages = renderer.root.findAllByType(Message);
      expect(messages).toHaveLength(2);
      const [prefixMessage, ownMessage] = messages;

      // Message & Reply use sourceRoom (so Copy Link, avatars, quoted replies resolve in Alpha).
      expect(prefixMessage!.props.room).toBe(sourceRoom);
      expect(prefixMessage!.props.reply.props.room).toBe(sourceRoom);
      expect(ownMessage!.props.room.roomId).toBe('!room:example.org');

      // Open in original thread navigates to sourceRoom.
      act(() => {
        prefixMessage!.props.onOpenInOriginalThread?.();
      });
      expect(navigateRoomThreadMock).toHaveBeenCalledWith('!alpha:example.org', '$parent', '$p1', {
        preserveOverviewOrigin: true,
      });

      // Sender click opens user profile in sourceRoom.
      const fakeEvent = {
        currentTarget: {
          getAttribute: (name: string) => (name === 'data-user-id' ? '@alice:example.org' : null),
          getBoundingClientRect: () => ({ top: 0, left: 0, width: 10, height: 10 }),
        },
        stopPropagation: vi.fn(),
      };
      act(() => {
        prefixMessage!.props.onUserClick?.(fakeEvent);
      });
      expect(openUserRoomProfileMock).toHaveBeenCalledWith(
        '!alpha:example.org',
        undefined,
        '@alice:example.org',
        expect.anything()
      );

      // Content uses sourceRoom display name and suppresses URL preview because sourceRoom is encrypted
      // while the unencrypted target room still allows URL previews on its own row.
      const contents = renderer.root.findAllByType(RenderMessageContent);
      expect(contents[0]!.props.roomId).toBe('!alpha:example.org');
      expect(contents[0]!.props.displayName).toBe('Alice in Alpha');
      expect(contents[0]!.props.urlPreview).toBe(false);
      expect(contents[1]!.props.roomId).toBe('!room:example.org');
      expect(contents[1]!.props.urlPreview).toBe(true);

      // Fork from here on an unencrypted cross-room prefix row preserves roomId.
      sourceRoom.hasEncryptionStateEvent = () => false;
      const unenc = await mountFeature([rowFor(crossPrefixMsg, 0)], '$fork', new Set(['$p1']));
      act(() => {
        unenc.renderer.root.findByType(Message).props.onForkClick?.('$p1');
      });
      expect(startFork).toHaveBeenCalledWith({
        roomId: '!alpha:example.org',
        threadId: '$parent',
        eventId: '$p1',
      });
    } finally {
      matrixClientMock.getRoom.mockImplementation(() => null);
    }
  });

  it('binds user mention clicks in cross-room prefix rows to eventRoom while delegating room mentions', async () => {
    const sourceRoom = makeRoom({ roomId: '!alpha:example.org' });
    matrixClientMock.getRoom.mockImplementation(((id: string) =>
      id === '!alpha:example.org' ? sourceRoom : null) as never);

    try {
      const crossPrefixMsg = makeEvent('$p1', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
        content: { msgtype: 'm.text', body: 'Hello @bob:example.org' },
      }) as unknown as MatrixEvent;

      const { renderer } = await mountFeature(
        [rowFor(crossPrefixMsg, 0)],
        '$fork',
        new Set(['$p1'])
      );
      const content = renderer.root.findByType(RenderMessageContent);

      const userMentionEvent = {
        currentTarget: {
          getAttribute: (name: string) => (name === 'data-mention-id' ? '@bob:example.org' : null),
          getBoundingClientRect: () => ({ top: 1, left: 2, width: 30, height: 14 }),
        },
        preventDefault: vi.fn(),
      };
      // HTML parser mention click opens user profile in sourceRoom (!alpha:example.org).
      act(() => {
        content.props.htmlReactParserOptions.handleMentionClick(userMentionEvent);
      });
      expect(userMentionEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(openUserRoomProfileMock).toHaveBeenCalledWith(
        '!alpha:example.org',
        undefined,
        '@bob:example.org',
        expect.anything()
      );

      // Linkify plain-text mention click also binds to sourceRoom (!alpha:example.org).
      openUserRoomProfileMock.mockClear();
      const linkified = content.props.linkifyOpts.render('https://matrix.to/#/@bob:example.org');
      act(() => {
        linkified.customProps.onClick(userMentionEvent);
      });
      expect(openUserRoomProfileMock).toHaveBeenCalledWith(
        '!alpha:example.org',
        undefined,
        '@bob:example.org',
        expect.anything()
      );

      // Room mentions still delegate to the room mention handler.
      const roomMentionEvent = {
        currentTarget: {
          getAttribute: (name: string) =>
            name === 'data-mention-id' ? '!gamma:example.org' : null,
          getBoundingClientRect: () => ({ top: 0, left: 0, width: 10, height: 10 }),
        },
        preventDefault: vi.fn(),
      };
      act(() => {
        content.props.htmlReactParserOptions.handleMentionClick(roomMentionEvent);
      });
      expect(mentionClickMock).toHaveBeenCalledWith(roomMentionEvent);
    } finally {
      matrixClientMock.getRoom.mockImplementation(() => null);
    }
  });

  it('resolves off-prefix reply quotes in eventRoom (standalone room message vs other thread vs thread root)', async () => {
    const { Message } = await import('../../messages/Message');
    const standalone = makeEvent('$standalone', {
      roomId: '!alpha:example.org',
      content: { msgtype: 'm.text', body: 'Standalone in Alpha' },
    });
    const otherThreadReply = makeEvent('$otherReply', {
      roomId: '!alpha:example.org',
      threadRootId: '$otherThread',
      content: { msgtype: 'm.text', body: 'Reply in other thread' },
    });
    const otherThreadRoot = makeEvent('$otherRoot', {
      roomId: '!alpha:example.org',
      isThreadRoot: true,
      content: { msgtype: 'm.text', body: 'Other thread root' },
    });
    const sourceRoom = makeRoom({
      roomId: '!alpha:example.org',
      liveEvents: [standalone, otherThreadReply, otherThreadRoot],
    });
    matrixClientMock.getRoom.mockImplementation(((id: string) =>
      id === '!alpha:example.org' ? sourceRoom : null) as never);

    try {
      const parentRootQuotingStandalone = makeEvent('$parent', {
        roomId: '!alpha:example.org',
        isThreadRoot: true,
        replyTo: '$standalone',
        content: { msgtype: 'm.text', body: 'Thread root quoting standalone' },
      }) as unknown as MatrixEvent;
      const prefixQuotingOtherThread = makeEvent('$p1', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
        replyTo: '$otherReply',
        content: { msgtype: 'm.text', body: 'Prefix quoting other thread reply' },
      }) as unknown as MatrixEvent;
      const prefixQuotingOtherRoot = makeEvent('$p2', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
        replyTo: '$otherRoot',
        content: { msgtype: 'm.text', body: 'Prefix quoting other thread root' },
      }) as unknown as MatrixEvent;
      const prefixQuotingUnloaded = makeEvent('$p3', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
        replyTo: '$unloaded',
        content: { msgtype: 'm.text', body: 'Prefix quoting unloaded event' },
      }) as unknown as MatrixEvent;

      const { renderer } = await mountFeature(
        [
          rowFor(parentRootQuotingStandalone, 0),
          rowFor(prefixQuotingOtherThread, 1),
          rowFor(prefixQuotingOtherRoot, 2),
          rowFor(prefixQuotingUnloaded, 3),
        ],
        '$fork',
        new Set(['$parent', '$p1', '$p2', '$p3'])
      );
      const messages = renderer.root.findAllByType(Message);

      // Quoting a standalone room message navigates to the room event in Alpha, not $parent thread.
      act(() => {
        messages[0]!.props.reply.props.onClick?.();
      });
      expect(navigateRoomMock).toHaveBeenCalledWith('!alpha:example.org', '$standalone', {
        preserveOverviewOrigin: true,
      });
      expect(navigateRoomThreadMock).not.toHaveBeenCalled();

      // Quoting a reply from another thread navigates to that thread at the quoted reply.
      navigateRoomMock.mockClear();
      act(() => {
        messages[1]!.props.reply.props.onClick?.();
      });
      expect(navigateRoomThreadMock).toHaveBeenCalledWith(
        '!alpha:example.org',
        '$otherThread',
        '$otherReply',
        { preserveOverviewOrigin: true }
      );
      expect(navigateRoomMock).not.toHaveBeenCalled();

      // Quoting another thread's root navigates to that thread root.
      navigateRoomThreadMock.mockClear();
      act(() => {
        messages[2]!.props.reply.props.onClick?.();
      });
      expect(navigateRoomThreadMock).toHaveBeenCalledWith(
        '!alpha:example.org',
        '$otherRoot',
        undefined,
        { preserveOverviewOrigin: true }
      );

      // Quoting an unloaded event navigates to the room event in Alpha (where deep-link redirect resolves it).
      navigateRoomMock.mockClear();
      navigateRoomThreadMock.mockClear();
      act(() => {
        messages[3]!.props.reply.props.onClick?.();
      });
      expect(navigateRoomMock).toHaveBeenCalledWith('!alpha:example.org', '$unloaded', {
        preserveOverviewOrigin: true,
      });
      expect(navigateRoomThreadMock).not.toHaveBeenCalled();
    } finally {
      matrixClientMock.getRoom.mockImplementation(() => null);
    }
  });

  it('resolves source-room reactions from eventRoom.getUnfilteredTimelineSet() when no SDK Thread exists', async () => {
    const { Message } = await import('../../messages/Message');
    const sourceReactions = { tag: 'alpha-reactions' };
    const sourceRoom = makeRoom({ roomId: '!alpha:example.org' });
    Object.assign(sourceRoom.getUnfilteredTimelineSet(), {
      relations: {
        getChildEventsForEvent: (eventId: string) =>
          eventId === '$parent' ? sourceReactions : undefined,
      },
    });
    matrixClientMock.getRoom.mockImplementation(((id: string) =>
      id === '!alpha:example.org' ? sourceRoom : null) as never);

    try {
      const parentRoot = makeEvent('$parent', {
        roomId: '!alpha:example.org',
        isThreadRoot: true,
        content: { msgtype: 'm.text', body: 'Single-message parent root' },
      }) as unknown as MatrixEvent;

      const { renderer } = await mountFeature(
        [rowFor(parentRoot, 0)],
        '$fork',
        new Set(['$parent'])
      );
      const prefixMessage = renderer.root.findByType(Message);
      expect(prefixMessage.props.relations).toBe(sourceReactions);
    } finally {
      matrixClientMock.getRoom.mockImplementation(() => null);
    }
  });

  it('keeps forkTargetRoom and checks target room thread mode for "Fork from here" inside a cross-room draft', async () => {
    const { Message } = await import('../../messages/Message');
    const makeModeRoom = (roomId: string, mode: 'room' | 'thread') =>
      Object.assign(makeRoom({ roomId }), {
        currentState: {
          getStateEvents: (type: string, key: string) =>
            type === ROOM_THREAD_MODE_EVENT && key === '' ? { getContent: () => ({ mode }) } : null,
        },
      }) as unknown as Room;

    const alphaRoomMode = makeModeRoom('!alpha:example.org', 'room');
    const betaThreadMode = makeModeRoom('!beta:example.org', 'thread');
    const roomsById = new Map<string, Room>([
      [alphaRoomMode.roomId, alphaRoomMode],
      [betaThreadMode.roomId, betaThreadMode],
    ]);
    matrixClientMock.getRoom.mockImplementation(
      ((id: string) => roomsById.get(id) ?? null) as never
    );

    try {
      const earlierMsg = makeEvent('$a', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
        content: { msgtype: 'm.text', body: 'Earlier message in Alpha' },
      }) as unknown as MatrixEvent;

      // Alpha is in room mode, Beta is in thread mode -> Fork from here IS available and targets Beta.
      startFork.mockClear();
      const allowed = await mountFeature([rowFor(earlierMsg, 0)], '$parent', new Set(['$a']), {
        room: alphaRoomMode,
        forkTargetRoom: betaThreadMode,
      });
      const msg = allowed.renderer.root.findByType(Message);
      expect(msg.props.onForkClick).toBeDefined();
      act(() => {
        msg.props.onForkClick?.('$a');
      });
      expect(startFork).toHaveBeenCalledWith(
        { threadId: '$parent', eventId: '$a' },
        '!beta:example.org'
      );

      // Alpha is in thread mode, Beta is in room mode -> Fork from here is suppressed because Beta ignores threads.
      const alphaThreadMode = makeModeRoom('!alpha:example.org', 'thread');
      const betaRoomMode = makeModeRoom('!beta:example.org', 'room');
      roomsById.set(alphaThreadMode.roomId, alphaThreadMode);
      roomsById.set(betaRoomMode.roomId, betaRoomMode);

      const blocked = await mountFeature([rowFor(earlierMsg, 0)], '$parent', new Set(['$a']), {
        room: alphaThreadMode,
        forkTargetRoom: betaRoomMode,
      });
      expect(blocked.renderer.root.findByType(Message).props.onForkClick).toBeUndefined();
    } finally {
      matrixClientMock.getRoom.mockImplementation(() => null);
    }
  });

  it("omits Title settings on inherited cross-room prefix summary markers (single and grouped) while keeping it on the fork's own markers", async () => {
    const sourceRoom = makeRoom({ roomId: '!alpha:example.org' });
    openRoomSettings.mockClear();
    matrixClientMock.getRoom.mockImplementation(((id: string) =>
      id === '!alpha:example.org' ? sourceRoom : null) as never);

    try {
      const inheritedSingle = summaryEvent('$alpha-summary-1', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
      });
      const inheritedRunHead = summaryEvent('$alpha-summary-2', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
      });
      const inheritedRunTail = summaryEvent('$alpha-summary-3', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
      });
      const ownSummary = summaryEvent('$beta-summary-1', {
        roomId: '!room:example.org',
        threadRootId: '$fork',
      });

      const rows: TimelineMessageRow[] = [
        rowFor(inheritedSingle, 0),
        { ...rowFor(inheritedRunHead, 1), quietRun: [rowFor(inheritedRunTail, 2)] },
        rowFor(ownSummary, 3),
      ];
      const { renderer, data, update, room } = await mountFeature(
        rows,
        '$fork',
        new Set(['$alpha-summary-1', '$alpha-summary-2', '$alpha-summary-3'])
      );
      ['$alpha-summary-1', '$alpha-summary-2', '$alpha-summary-3', '$beta-summary-1'].forEach(
        (id) => data.threadSummaryTimeline.markersByEventId.set(id, { first: false })
      );
      update();

      const markers = summaryMarkers(renderer);
      expect(markers).toHaveLength(4);
      // Single inherited marker and both markers in the inherited grouped run are read-only.
      expect(markers[0]!.props.onOpenSettings).toBeUndefined();
      expect(markers[1]!.props.onOpenSettings).toBeUndefined();
      expect(markers[2]!.props.onOpenSettings).toBeUndefined();

      // The fork's own title marker in the target room still opens the target room's settings.
      expect(markers[3]!.props.onOpenSettings).toBeTypeOf('function');
      (markers[3]!.props.onOpenSettings as () => void)();
      expect(openRoomSettings).toHaveBeenCalledTimes(1);
      expect(openRoomSettings).toHaveBeenCalledWith(room().roomId, RoomSettingsPage.MindroomPage);
    } finally {
      matrixClientMock.getRoom.mockImplementation(() => null);
    }
  });

  it('reuses cached per-room renderers for cross-room rows across re-renders and rebuilds on encryption change', async () => {
    const { Message } = await import('../../messages/Message');
    let sourceEncrypted = false;
    const sourceRoom = makeRoom({ roomId: '!alpha:example.org' });
    sourceRoom.hasEncryptionStateEvent = () => sourceEncrypted;
    settingsState.urlPreview = true;
    settingsState.encUrlPreview = false;
    matrixClientMock.getRoom.mockImplementation(((id: string) =>
      id === '!alpha:example.org' ? sourceRoom : null) as never);

    try {
      const firstPrefix = makeEvent('$p1', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
        content: { msgtype: 'm.text', body: 'First prefix row' },
      }) as unknown as MatrixEvent;
      const secondPrefix = makeEvent('$p2', {
        roomId: '!alpha:example.org',
        threadRootId: '$parent',
        content: { msgtype: 'm.text', body: 'Second prefix row' },
      }) as unknown as MatrixEvent;

      const { renderer, update } = await mountFeature(
        [rowFor(firstPrefix, 0), rowFor(secondPrefix, 1)],
        '$fork',
        new Set(['$p1', '$p2']),
        { tilePlacement: { start: 0 } }
      );
      const initialContents = renderer.root.findAllByType(RenderMessageContent);
      const initialMessages = renderer.root.findAllByType(Message);
      const firstLinkifyOpts = initialContents[0]!.props.linkifyOpts;
      const firstHtmlParser = initialContents[0]!.props.htmlReactParserOptions;
      const firstOnUserClick = initialMessages[0]!.props.onUserClick;
      expect(firstLinkifyOpts).toBe(initialContents[1]!.props.linkifyOpts);
      expect(firstHtmlParser).toBe(initialContents[1]!.props.htmlReactParserOptions);
      expect(firstOnUserClick).toBe(initialMessages[1]!.props.onUserClick);
      expect(initialContents[0]!.props.urlPreview).toBe(true);

      // Re-rendering with unchanged inputs reuses the exact same cached renderer objects.
      update();
      const rerenderedContent = renderer.root.findAllByType(RenderMessageContent)[0]!;
      const rerenderedMessage = renderer.root.findAllByType(Message)[0]!;
      expect(rerenderedContent.props.linkifyOpts).toBe(firstLinkifyOpts);
      expect(rerenderedContent.props.htmlReactParserOptions).toBe(firstHtmlParser);
      expect(rerenderedMessage.props.onUserClick).toBe(firstOnUserClick);

      // Flipping the source room's encryption state invalidates its cached entry.
      sourceEncrypted = true;
      update();
      const encryptedContent = renderer.root.findAllByType(RenderMessageContent)[0]!;
      expect(encryptedContent.props.urlPreview).toBe(false);
      expect(encryptedContent.props.htmlReactParserOptions).not.toBe(firstHtmlParser);
    } finally {
      matrixClientMock.getRoom.mockImplementation(() => null);
    }
  });

  it('keeps an agent row on LiveReplyMessageContent when stream metadata arrives on edit', async () => {
    const agentEvent = makeEvent('$agent-reply', {
      sender: '@mindroom_dev:example.org',
      content: { msgtype: 'm.text', body: 'Initial' },
    });
    const { renderer, update } = await mountFeature([rowFor(agentEvent as unknown as MatrixEvent)]);
    const initialLive = renderer.root.findAllByType(LiveReplyMessageContent);
    expect(initialLive).toHaveLength(1);
    const initialContent = renderer.root.findByType(RenderMessageContent);

    Object.assign(agentEvent, {
      __editedEvent: makeEvent('$agent-reply|edit', {
        sender: '@mindroom_dev:example.org',
        ts: 2,
        content: {
          msgtype: 'm.text',
          body: 'Streaming update',
          'io.mindroom.stream_status': 'streaming',
          'io.mindroom.ai_run': { version: 1, status: 'streaming' },
        },
      }),
    });
    update();

    expect(renderer.root.findAllByType(LiveReplyMessageContent)).toHaveLength(1);
    expect(renderer.root.findByType(RenderMessageContent)).toBe(initialContent);
  });
});
