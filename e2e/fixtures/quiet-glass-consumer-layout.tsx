import { useRef, useState } from 'react';
import { Box } from 'folds';
import { createClient, KnownMembership, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import { BrowserRouter } from 'react-router-dom';
import { UploadCard, UploadCardCancel } from '../../src/app/composer/upload/UploadCard';
import { DesktopAccessAgentPicker } from '../../src/app/desktop-access/DesktopAccessModalViews';
import { MacAccessChoices } from '../../src/app/desktop-access/MacAccessChoices';
import { threadLinkIndex } from '../../src/app/event-store/thread-links/threadLinkIndex';
import { ScreenSizeProvider, useScreenSize } from '../../src/app/lib/hooks/useScreenSize';
import { installOverlayFocus } from '../../src/app/lib/overlayFocus';
import { MatrixClientProvider } from '../../src/app/matrix/hooks/useMatrixClient';
import { RoomProvider } from '../../src/app/matrix/hooks/useRoom';
import { parsePowerLevels } from '../../src/app/matrix/protocol/powerLevels';
import { RoomAddresses } from '../../src/app/rooms/settings/general/RoomAddresses';
import { PowersEditor } from '../../src/app/rooms/settings/permissions/PowersEditor';
import links from '../../src/app/matrix/protocol/__fixtures__/thread-links-v2.json';
import { CaptureInput } from '../../src/app/quick-capture/CaptureInput';
import { Page as CapturePage } from '../../src/app/quick-capture/QuickCapturePage.css';
import { usePageZoom } from '../../src/app/theme/usePageZoom';
import { LinkedThreadsChip } from '../../src/app/threads/links/LinkedThreadsChip';

const source = links.manualHalves[0]!;
const target = links.manualHalves[1]!;
const client = createClient({
  baseUrl: location.origin,
  userId: source.sender,
  store: new MemoryStore(),
  fetchFn: () => Promise.resolve(Response.json({ chunk: [] })),
});
const addRoom = (roomId: string, name: string) => {
  const room = new Room(roomId, client, source.sender);
  room.name = name;
  room.updateMyMembership(KnownMembership.Join);
  client.store.storeRoom(room);
  return room;
};
const planning = addRoom(source.room_id, 'Planning');
const notes = addRoom(target.room_id, 'Notes');
const targetId = target.content['m.relates_to'].event_id;
const event = {
  room_id: notes.roomId,
  sender: source.sender,
  type: 'm.room.message',
  origin_server_ts: Date.UTC(2030, 1, 11, 12),
};
void notes.addLiveEvents(
  [
    new MatrixEvent({
      ...event,
      event_id: targetId,
      content: { msgtype: 'm.text', body: 'Review the map' },
      unsigned: {
        'm.relations': {
          'm.thread': {
            'io.mindroom.title': {
              ...event,
              event_id: '$map-title',
              content: {
                msgtype: 'm.notice',
                body: 'Map',
                'io.mindroom.thread_summary': { version: 1, summary: 'Map' },
                'm.relates_to': { rel_type: 'm.thread', event_id: targetId },
              },
            },
          },
        },
      },
    }),
  ],
  { addToState: false }
);
links.manualHalves.forEach((marker) => threadLinkIndex(client).record(new MatrixEvent(marker)));
installOverlayFocus();

const noop = () => undefined;
Object.defineProperty(window, 'mindroomDesktop', {
  value: {
    onShellEvent: () => noop,
    quickCapture: {
      captureScreenshot: () => Promise.resolve({ ok: false, code: 'UNSUPPORTED' }),
    },
  },
});

function CaptureExample({ initialText }: { initialText: string }) {
  const [text, setText] = useState(initialText);
  const [images, setImages] = useState<File[]>([]);
  const entryOwner = useRef<string | undefined>(undefined);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  return (
    <div className={CapturePage}>
      <CaptureInput
        roomId={null}
        text={text}
        onText={setText}
        images={images}
        onImages={setImages}
        started={undefined}
        onStarted={noop}
        entryOwner={entryOwner}
        request={() => Promise.resolve({ ok: false, error: 'no-room' })}
        apple
        inputRef={inputRef}
        onFocus={noop}
        onToList={noop}
        onPicker={noop}
        onOpened={() => Promise.resolve()}
      />
    </div>
  );
}

export function ConsumerLayout() {
  const size = useScreenSize();
  usePageZoom();
  const powerDraft = new URLSearchParams(location.search).has('powerDraft');
  return (
    <ScreenSizeProvider value={size}>
      <MatrixClientProvider value={client}>
        {powerDraft ? (
          <RoomProvider value={planning}>
            <PowersEditor requestClose={noop} powerLevels={parsePowerLevels()} />
          </RoomProvider>
        ) : (
          <BrowserRouter>
            <Box
              as="main"
              direction="Column"
              gap="300"
              style={{ margin: '1rem', inlineSize: 'min(34rem, calc(100% - 2rem))' }}
            >
              <div>
                <LinkedThreadsChip
                  room={planning}
                  threadId={source.content['m.relates_to'].event_id}
                />
              </div>
              <MacAccessChoices
                label="Access level"
                value="view"
                options={[
                  { value: 'view', label: 'View' },
                  { value: 'control', label: 'Control' },
                ]}
                onChange={noop}
              />
              <DesktopAccessAgentPicker
                agents={[
                  { userId: '@fern:example.invalid', agentName: 'fern', displayName: 'Fern' },
                ]}
                snapshot={null}
                onRetry={noop}
                onChoose={noop}
                onClose={noop}
              />
              <UploadCard
                name="trail-map.zip"
                mimeType="application/zip"
                after={<UploadCardCancel label="Cancel upload" onClick={noop} />}
              >
                Uploading
              </UploadCard>
              <section aria-label="Idle Quick Capture">
                <CaptureExample initialText="" />
              </section>
              <section aria-label="Ready Quick Capture">
                <CaptureExample initialText="Check the trail map" />
              </section>
            </Box>
          </BrowserRouter>
        )}
      </MatrixClientProvider>
    </ScreenSizeProvider>
  );
}

export function RoomAddressesLayout() {
  const [{ aliasClient, room }] = useState(() => {
    const server = 'workspace-archive.matrix.example.test:8448';
    const userId = `@admin:${server}`;
    const aliasClient = createClient({
      baseUrl: location.origin,
      userId,
      fetchFn: () => Promise.resolve(Response.json({ aliases: [] })),
    });
    const room = new Room(`!addresses:${server}`, aliasClient, userId);
    return { aliasClient, room };
  });
  return (
    <MatrixClientProvider value={aliasClient}>
      <main style={{ margin: '1rem', maxInlineSize: '34rem' }}>
        <RoomAddresses room={room} />
      </main>
    </MatrixClientProvider>
  );
}
