import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import i18n from '../../src/app/i18n/i18n';
import { LiveCaptureIndicator } from '../../src/app/composer/capture/LiveCaptureIndicator';
import { liveCaptureAtom } from '../../src/app/composer/capture/liveCapture';
import type {
  DictationSession,
  DictationSnapshot,
} from '../../src/app/composer/dictation/dictationSession';
import { DictationSendErrorNotice } from '../../src/app/composer/dictation/DictationSendErrorNotice';
import { detachedDictationErrorAtom } from '../../src/app/composer/roomInputDrafts';
import { MatrixClientProvider } from '../../src/app/matrix/hooks/useMatrixClient';
import { useMarkPhoneSectionRoot } from '../../src/app/navigation/phoneNavDrawer';
import { PhoneNavDrawer } from '../../src/app/sidebar/PhoneNavDrawer';
import { applyThemeToDom } from '../../src/app/theme/themeBootstrap';
import { LightTheme } from '../../src/app/theme/useTheme';
import { NoticeSlot } from '../../src/app/ui/noticeSlots';
import { Sidebar } from '../../src/app/ui/sidebar/SidebarItem';

const query = new URLSearchParams(window.location.search);
const place = query.has('sheet') ? 'sheet' : 'drawer';
const live = query.has('live');
applyThemeToDom(LightTheme);

const store = createStore();
if (live) {
  const snapshot: DictationSnapshot = {
    phase: 'failed',
    elapsedMs: 4_000,
    waveform: [],
    sampleCount: 0,
    pendingUploads: 0,
    failedSegments: 1,
    completedSegments: 0,
    hasPartialText: false,
    hasVoiceAudio: false,
    previewText: '',
    interrupted: false,
    recovered: false,
    hasClient: true,
  };
  const session = {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    discard: async () => undefined,
  } as unknown as DictationSession;
  store.set(liveCaptureAtom, { kind: 'dictation', session });
} else {
  store.set(detachedDictationErrorAtom, {
    ownerKey: 'fixture',
    roomName: 'Example room',
    kind: 'failed',
    target: {
      kind: 'thread',
      roomId: '!example:example.org',
      threadId: '$example:example.org',
      threadTitle: 'An example discussion with a deliberately long title '.repeat(5).trim(),
    },
  });
}
const client = { getRoom: () => null } as unknown as MatrixClient;

function RailOnlyDrawer() {
  useMarkPhoneSectionRoot();
  return (
    <div style={{ position: 'relative', blockSize: '100dvh' }}>
      <PhoneNavDrawer nav={<Sidebar aria-label="Example navigation" />} />
    </div>
  );
}

void i18n.changeLanguage(live ? 'de' : 'en').then(() => {
  document.documentElement.dir = query.has('rtl') ? 'rtl' : 'ltr';
  createRoot(document.getElementById('root')!).render(
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <MemoryRouter initialEntries={['/threads/']}>
          {place === 'drawer' ? (
            <RailOnlyDrawer />
          ) : (
            <section aria-label="Phone panel" style={{ inlineSize: 300, overflow: 'hidden' }}>
              <NoticeSlot place="sheet" />
            </section>
          )}
          {live ? <LiveCaptureIndicator /> : <DictationSendErrorNotice />}
        </MemoryRouter>
      </MatrixClientProvider>
    </Provider>
  );
});
