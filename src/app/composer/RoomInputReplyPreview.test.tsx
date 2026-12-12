// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { waitFor } from '@testing-library/react';
import { createStore } from 'jotai';
import { createClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { Icon, Icons } from 'folds';
import { act, create } from 'react-test-renderer';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../event-store/cache/db';
import { loadCachedThreadEvent } from '../event-store/cache/eventRepository';
import { keepEncryptedRoomTextOffDisk } from '../matrix/client/encryptedRoomTextOffDisk';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { getMessageRelation } from '../matrix/send/composeMessageRelation';
import { putSession } from '../matrix/session/sessions';
import { getSubmissionRowActions } from '../timeline/message-rendering/renderSubmissionGroupRow';
import { buildRoomTimelineReplyDraft } from '../timeline/roomTimelineReplyDraft';
import {
  keepReplyDraft,
  restoreKeptReplyDraft,
  roomIdToReplyDraftAtomFamily,
  type IReplyDraft,
} from './roomInputDrafts';
import { RoomInputReplyPreview } from './RoomInputReplyPreview';

vi.mock('react-i18next', async (importOriginal) => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return {
    ...(await importOriginal<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn }),
  };
});
vi.mock('../messages/layout/layout', () => ({
  ReplyLayout: ({
    username,
    children,
  }: {
    username: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div>
      {username}
      {children}
    </div>
  ),
}));
vi.mock('./RoomInputExtensions', () => ({
  RoomInputReplyContext: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../members/useMemberPowerTag', () => ({
  useGetMemberPowerTag: () => () => undefined,
}));
vi.mock('../matrix/hooks/usePowerLevels', () => ({ usePowerLevelsContext: () => ({}) }));
vi.mock('../matrix/hooks/useRoom', () => ({ useIsDirectRoom: () => false }));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set() }));
vi.mock('../members/usePowerLevelTags', () => ({ usePowerLevelTags: () => ({}) }));
vi.mock('../theme/useTheme', () => ({ useTheme: () => ({ kind: 'light' }) }));
vi.mock('../preferences/useSetting', () => ({ useSetting: () => [false] }));

const room = {
  getMember: (userId: string) =>
    userId === '@alice:server' ? { userId, rawDisplayName: 'Alice' } : null,
} as unknown as Room;

const previewFor = (draft: Partial<IReplyDraft>, previewRoom = room) => (
  <RoomInputReplyPreview
    room={previewRoom}
    replyDraft={{ userId: '@mindroom_atlas:server', eventId: '$reply', body: '', ...draft }}
    submitPending={false}
    onCancel={() => undefined}
  />
);

const mountPreview = (draft: Partial<IReplyDraft>) => {
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(previewFor(draft));
  });
  return renderer;
};

const renderPreview = (draft: Partial<IReplyDraft>) => {
  const renderer = mountPreview(draft);
  const text = JSON.stringify(renderer.toJSON());
  act(() => renderer.unmount());
  return text;
};

it('restores a submission caption from the unopened thread cache without changing the reply target', async () => {
  const userId = '@alice:server';
  const roomId = '!submission:server';
  const baseUrl = 'https://example.test';
  const { sessionId } = putSession({ baseUrl, userId, deviceId: 'device', accessToken: 'test' });
  const mx = createClient({ baseUrl, userId });
  const encryptedRoom = new Room(roomId, mx, userId);
  vi.spyOn(mx, 'getRoom').mockReturnValue(encryptedRoom);
  const fetchEvent = vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue({ errcode: 'M_NOT_FOUND' });
  vi.spyOn(encryptedRoom, 'hasEncryptionStateEvent').mockReturnValue(true);
  onTestFinished(keepEncryptedRoomTextOffDisk(mx, []));
  onTestFinished(() => localStorage.clear());
  onTestFinished(() => deleteCacheStoreDb(sessionId));
  const base = { room_id: roomId, sender: userId, type: 'm.room.message' };
  const event = (event_id: string, content: Record<string, unknown>, origin_server_ts = 1) =>
    new MatrixEvent({ ...base, event_id, origin_server_ts, content });
  const upload = event('$upload', { msgtype: 'm.file', body: 'report.pdf' });
  const caption = event('$caption', {
    msgtype: 'm.text',
    body: 'Original caption',
    'm.relates_to': { rel_type: RelationType.Thread, event_id: '$upload' },
  });
  const edit = event(
    '$edit',
    {
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Edited caption',
        formatted_body: '<b>Edited caption</b>',
      },
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$caption' },
    },
    2
  );
  caption.setUnsigned({ 'm.relations': { 'm.replace': edit.event } });
  const actions = getSubmissionRowActions(
    {
      anchor: upload,
      caption,
      attachments: [upload],
      members: [upload, caption],
      inlineFileIds: new Set(),
      contentKey: '',
    },
    encryptedRoom,
    undefined,
    encryptedRoom.getUnfilteredTimelineSet(),
    () => true
  );
  expect(actions.quote(true)).not.toHaveProperty('quoteEventId');
  const source = actions.quote(false);
  const { draft } = buildRoomTimelineReplyDraft(
    encryptedRoom,
    source.target.getId()!,
    false,
    source
  )!;
  expect(draft).toMatchObject({ body: 'Edited caption', formattedBody: '<b>Edited caption</b>' });
  keepReplyDraft(userId, roomId, draft);
  const raw = localStorage.getItem(`roomInputReply:${JSON.stringify([userId, roomId])}`);
  expect(JSON.parse(raw ?? 'null')).toEqual({
    userId,
    eventId: '$upload',
    quoteEventId: '$caption',
    body: '',
  });

  const reloaded = createStore();
  restoreKeptReplyDraft(reloaded, userId, roomId);
  const restored = reloaded.get(roomIdToReplyDraftAtomFamily(roomId))!;
  expect(getMessageRelation(restored.eventId, restored.relation)).toEqual({
    'm.in_reply_to': { event_id: '$upload' },
  });
  encryptedRoom.addKnownEvent(upload);
  await saveThreadEventsToCache(sessionId, roomId, '$upload', [caption.event], upload.event);
  const queryClient = new QueryClient();
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      <QueryClientProvider client={queryClient}>
        <MatrixClientProvider value={mx}>
          {previewFor(restored, encryptedRoom)}
        </MatrixClientProvider>
      </QueryClientProvider>
    );
  });
  onTestFinished(() => {
    act(() => renderer.unmount());
    queryClient.clear();
  });
  const text = () => JSON.stringify(renderer.toJSON());
  expect(text()).toContain('report.pdf');
  await waitFor(() => expect(text()).toContain('Edited caption'));
  expect(encryptedRoom.findEventById('$caption')).toBeUndefined();
  expect(fetchEvent).not.toHaveBeenCalled();

  // Sync sees the redactions, but the SDK never held the caption or its edit.
  const redact = (id: string, ts: number) =>
    saveRoomEventsToCache(sessionId, roomId, [
      {
        ...base,
        event_id: `$redaction-${ts}`,
        origin_server_ts: ts,
        type: 'm.room.redaction',
        redacts: id,
        content: {},
      },
    ]);
  await act(async () => {
    await redact('$edit', 3);
    const cached = await loadCachedThreadEvent(sessionId, roomId, '$upload', '$caption');
    expect(cached?.content?.body).toBe('Original caption');
    expect(cached?.unsigned?.['m.relations']?.[RelationType.Replace]).toBeUndefined();
  });
  await waitFor(() => expect(text()).toContain('Original caption'));
  expect(text()).not.toContain('Edited caption');
  expect(encryptedRoom.redactedBundledEdits.has('$edit')).toBe(false);

  await act(async () => {
    await redact('$caption', 4);
    expect(await loadCachedThreadEvent(sessionId, roomId, '$upload', '$caption')).toBeUndefined();
  });
  await waitFor(() => expect(text()).toContain('report.pdf'));
  expect(text()).not.toContain('Edited caption');
  expect(encryptedRoom.redactedBundledEdits.has('$caption')).toBe(false);
  expect(fetchEvent).not.toHaveBeenCalled();
});

it('shows a canvas title as written, not as Markdown', () => {
  const body = 'Interactive panel: 1. Pick a time. Open it in MindRoom Chat to respond.';
  expect(renderPreview({ body, previewText: '1. Pick a time' })).toContain('"1. Pick a time"');
  // A title that would preview as a Markdown rule still shows.
  expect(renderPreview({ body, previewText: '---' })).toContain('"---"');
  // Members are named as in the sent quote.
  expect(renderPreview({ body, previewText: 'Pick a time with @alice:server' })).toContain(
    '"Pick a time with @Alice"'
  );
});

it('previews a message body without its Markdown', () => {
  expect(renderPreview({ body: '**Done** with `config.yaml`' })).toContain(
    '"Done with config.yaml"'
  );
});

it('shows the direction controls of a message or a canvas title as code points', () => {
  expect(renderPreview({ body: 'Open invoice‮txt.exe‬ now.' })).toContain(
    '"Open invoice<U+202E>txt.exe<U+202C> now."'
  );
  expect(renderPreview({ body: 'Interactive panel', previewText: 'Plan‮ weiver‬' })).toContain(
    '"Plan<U+202E> weiver<U+202C>"'
  );
});

it('shows a non-shrinking reply icon before the preview and cancel button after it for normal replies', () => {
  const renderer = mountPreview({ body: 'A very long reply body' });
  const row = renderer.toJSON() as {
    type: string;
    children: Array<{ type: string; props: Record<string, unknown> }>;
  };
  expect(row.children).toHaveLength(3);
  expect(row.children[0]?.type).toBe('svg');
  expect(row.children[1]?.type).toBe('div');
  expect(row.children[2]?.type).toBe('button');
  expect(row.children[2]?.props).toMatchObject({
    'aria-label': 'Cancel reply',
    style: { flexShrink: 0 },
  });

  const icons = renderer.root.findAllByType(Icon);
  expect(icons.map((icon) => icon.props.src)).toEqual([Icons.ReplyArrow, Icons.Cross]);
  expect(icons[0]?.props.style).toEqual({ flexShrink: 0 });
  expect(icons[0]?.props['data-directional']).toBe(true);
  act(() => renderer.unmount());
});

it('omits the reply arrow for thread replies and keeps the non-shrinking trailing cancel button', () => {
  const renderer = mountPreview({
    body: 'A very long thread reply body',
    relation: { rel_type: RelationType.Thread, event_id: '$root' },
  });
  const row = renderer.toJSON() as {
    type: string;
    children: Array<{ type: string; props: Record<string, unknown> }>;
  };
  expect(row.children).toHaveLength(2);
  expect(row.children[0]?.type).toBe('div');
  expect(row.children[1]?.type).toBe('button');
  expect(row.children[1]?.props).toMatchObject({
    'aria-label': 'Cancel reply',
    style: { flexShrink: 0 },
  });

  const icons = renderer.root.findAllByType(Icon);
  expect(icons.map((icon) => icon.props.src)).toEqual([Icons.Cross]);
  act(() => renderer.unmount());
});
