import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import '../../src/app/i18n/i18n';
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
if (query.has('rtl')) document.documentElement.dir = 'rtl';
applyThemeToDom(LightTheme);

const store = createStore();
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
const client = { getRoom: () => null } as unknown as MatrixClient;

function RailOnlyDrawer() {
  useMarkPhoneSectionRoot();
  return (
    <div style={{ position: 'relative', blockSize: '100dvh' }}>
      <PhoneNavDrawer nav={<Sidebar aria-label="Example navigation" />} />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <Provider store={store}>
    <MatrixClientProvider value={client}>
      <MemoryRouter>
        {place === 'drawer' ? (
          <RailOnlyDrawer />
        ) : (
          <section aria-label="Phone panel" style={{ inlineSize: 300, overflow: 'hidden' }}>
            <NoticeSlot place="sheet" />
          </section>
        )}
        <DictationSendErrorNotice />
      </MemoryRouter>
    </MatrixClientProvider>
  </Provider>
);
