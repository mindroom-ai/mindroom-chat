import { useEffect, useState } from 'react';
import { Box, toRem } from 'folds';
import { Provider, createStore } from 'jotai';
import {
  createClient,
  EventType,
  KnownMembership,
  MatrixEvent,
  MemoryStore,
  Room,
} from 'matrix-js-sdk';
import { SecretRequestCard } from '../../src/app/approvals/SecretRequestCard';
import { AiEditSelectionPill, ComposerAiEdit } from '../../src/app/composer/aiEdit/ComposerAiEdit';
import { Anchor } from '../../src/app/composer/aiEdit/ComposerAiEdit.css';
import { ClientConfigProvider } from '../../src/app/config/useClientConfig';
import { createComposerEditor } from '../../src/app/editor/Editor';
import { ScreenSizeProvider, useScreenSize } from '../../src/app/lib/hooks/useScreenSize';
import { installOverlayFocus } from '../../src/app/lib/overlayFocus';
import { UserModeration } from '../../src/app/members/profile/UserModeration';
import { MatrixClientProvider } from '../../src/app/matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../src/app/matrix/state/roomList';
import * as profileCss from '../../src/app/desktop-profiles/ProfilesDialog.css';
import * as captureCss from '../../src/app/quick-capture/QuickCapturePage.css';
import { ForkToRoomDialog } from '../../src/app/threads/fork/ForkToRoomDialog';
import { KitButton } from '../../src/app/ui/kit/Button';

export function TouchFamilies({ selection = false }: { selection?: boolean }) {
  const userId = '@gardener:example.invalid';
  const [client] = useState(() => createClient({ baseUrl: location.origin, userId }));
  const [editor] = useState(createComposerEditor);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const noop = () => undefined;
  const ai = {
    selection: null,
    showButton: true,
    showVoice: true,
    open: () => true,
    close: noop,
    clear: noop,
    onChange: noop,
    onKeyDown: noop,
    submit: noop,
    speak: noop,
    applyVoice: noop,
    retry: noop,
    undo: noop,
  };
  if (selection) {
    const range = { anchor: { path: [0, 0], offset: 0 }, focus: { path: [0, 0], offset: 4 } };
    return (
      <div ref={setAnchor} className={Anchor} style={{ inlineSize: 280, marginBlockStart: 200 }}>
        <div contentEditable suppressContentEditableWarning>
          Plan the trail walk.
        </div>
        {anchor && (
          <AiEditSelectionPill
            ai={{ ...ai, panel: undefined, selection: range }}
            editor={editor}
            root={{ current: anchor }}
            range={range}
            phone
          />
        )}
      </div>
    );
  }
  return (
    <Box direction="Column" gap="400" style={{ inlineSize: toRem(280), padding: toRem(8) }}>
      <ComposerAiEdit phone ai={{ ...ai, panel: { kind: 'prompt', selection: false } }} />
      <ComposerAiEdit
        phone
        ai={{
          ...ai,
          panel: { kind: 'error', problem: 'rewriteError', retry: 'rewrite', floating: false },
        }}
      />
      <MatrixClientProvider value={client}>
        <ClientConfigProvider
          value={{ mindroom: { computers: { apiUrl: 'https://example.invalid' } } }}
        >
          <SecretRequestCard
            request={{
              kind: 'temporary',
              status: 'pending',
              requestId: 'test-request',
              requesterId: userId,
              reason: 'Inspect the orchard map.',
              expiresAt: Date.now() + 60_000,
              env: 'EXAMPLE_TOKEN',
              keep: { memory: 300, disk: 3600 },
              kept: null,
            }}
            roomId="!orchard:example.invalid"
            agentUserId="@mindroom_writer:example.invalid"
          />
        </ClientConfigProvider>
      </MatrixClientProvider>
    </Box>
  );
}

export function ForkRoomTouch() {
  const size = useScreenSize();
  useEffect(() => installOverlayFocus(), []);
  const [{ client, store, sourceRoom }] = useState(() => {
    const userId = '@gardener:example.invalid';
    const client = createClient({ baseUrl: location.origin, userId, store: new MemoryStore() });
    const store = createStore();
    const addRoom = (name: string) => {
      const room = new Room(`!${name.toLowerCase()}:example.invalid`, client, userId);
      room.name = name;
      room.updateMyMembership(KnownMembership.Join);
      client.store.storeRoom(room);
      return room;
    };
    const sourceRoom = addRoom('Workshop');
    const destinations = ['Garden', 'Nursery'].map(addRoom);
    const orchard = addRoom('Orchard');
    const responder = '@mindroom_writer:example.invalid';
    orchard.currentState.setStateEvents([
      new MatrixEvent({
        type: EventType.RoomMember,
        room_id: orchard.roomId,
        event_id: '$orchard-responder',
        sender: responder,
        state_key: responder,
        content: { membership: KnownMembership.Join },
      }),
    ]);
    store.set(allRoomsAtom, {
      type: 'INITIALIZE',
      rooms: [sourceRoom, ...destinations, orchard].map(({ roomId }) => roomId),
    });
    return { client, store, sourceRoom };
  });
  return (
    <Provider store={store}>
      <ScreenSizeProvider value={size}>
        <MatrixClientProvider value={client}>
          <ForkToRoomDialog
            sourceRoom={sourceRoom}
            onSelect={() => undefined}
            onClose={() => undefined}
          />
        </MatrixClientProvider>
      </ScreenSizeProvider>
    </Provider>
  );
}

export function PendingModeration() {
  const [{ client, room }] = useState(() => {
    const userId = '@moderator:example.invalid';
    const client = createClient({
      baseUrl: 'https://example.invalid',
      userId,
      fetchFn: () => Promise.reject(new Error('Unexpected fixture request.')),
    });
    client.ban = () => new Promise<never>(() => {});
    return { client, room: new Room('!trail:example.invalid', client, userId) };
  });
  return (
    <MatrixClientProvider value={client}>
      <main style={{ padding: toRem(24) }}>
        <UserModeration
          room={room}
          userId="@example-member:example.invalid"
          abilities={{ ban: true, kick: false, unban: false, invite: false, changePower: false }}
        />
      </main>
    </MatrixClientProvider>
  );
}

export function PeekAndProfileTouch() {
  return (
    <Box direction="Column" gap="400" style={{ padding: toRem(24) }}>
      <div className={captureCss.Item}>
        <span className={captureCss.Mark} aria-hidden />
        <div role="button" tabIndex={0} className={captureCss.Row} aria-expanded>
          <span className={captureCss.RowHead}>
            <span className={captureCss.RowTitle}>Capture thread</span>
          </span>
        </div>
        <div role="group" aria-label="Capture peek" className={captureCss.Peek}>
          <div
            role="group"
            aria-label="Peek actions"
            className={captureCss.PeekActions}
            style={{ inlineSize: toRem(128) }}
          >
            <KitButton size="sm">Open capture</KitButton>
            <KitButton size="sm">Mark resolved</KitButton>
          </div>
        </div>
      </div>
      <div role="group" aria-label="Profile actions" className={profileCss.RowActions}>
        <KitButton size="sm" fill="None" className={profileCss.Control}>
          Open
        </KitButton>
        <KitButton size="sm" fill="None" className={profileCss.Control}>
          Edit
        </KitButton>
      </div>
    </Box>
  );
}
