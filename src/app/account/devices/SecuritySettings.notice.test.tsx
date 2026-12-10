// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore, useAtom } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { type ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { DictationSendErrorNotice } from '../../composer/dictation/DictationSendErrorNotice';
import { detachedDictationErrorAtom } from '../../composer/roomInputDrafts';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { settingsModalAtom } from '../../navigation/settingsModal';
import { Modal500 } from '../../ui/Modal500';
import { SecuritySettings } from './SecuritySettings';

vi.unmock('../../ui/glass/GlassPrimitives');
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./serverEncryptionSetup', () => ({ hasServerEncryptionSetup: async () => false }));
vi.mock('../encryption/recoveryPassword', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../encryption/recoveryPassword')>()),
  setUpRecovery: async () => 'TEST RECOVERY KEY',
}));

const client = { getSafeUserId: () => '@designer:example.org' } as unknown as MatrixClient;

function SettingsPage() {
  const [settings, setSettings] = useAtom(settingsModalAtom);
  const { pathname } = useLocation();
  return (
    <>
      <output>{pathname}</output>
      {settings && (
        <Modal500 requestClose={() => setSettings(undefined)}>
          <h2>Settings</h2>
          <SecuritySettings
            trust={{ crossSigning: false, thisDeviceVerified: false, otherDevices: new Map() }}
          />
        </Modal500>
      )}
      <DictationSendErrorNotice />
    </>
  );
}

afterEach(cleanup);

it('keeps the saved-key step in Settings open until the user confirms saving it', async () => {
  const store = createStore();
  store.set(settingsModalAtom, {});
  render(
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <MemoryRouter initialEntries={['/activity/']}>
          <SettingsPage />
        </MemoryRouter>
      </MatrixClientProvider>
    </Provider>
  );
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  await act(async () => {
    click('Enable');
  });
  for (const label of ['Recovery password', 'Confirm recovery password']) {
    const input = screen.getByLabelText<HTMLInputElement>(label, { exact: true });
    fireEvent.change(input, { target: { value: 'invented test phrase' } });
    Object.assign(input.form!, { [input.name]: input });
  }
  await act(async () => {
    click('Continue');
  });
  click('Recovery key for other apps');
  const done = screen.getByRole<HTMLButtonElement>('button', { name: 'Done' });
  expect(done.disabled).toBe(true);

  const failure = {
    ownerKey: 'draft',
    roomName: 'Design',
    kind: 'failed',
    target: { kind: 'allThreads' },
  } as const;
  act(() => store.set(detachedDictationErrorAtom, failure));
  const jump = 'Could not finish dictated message. Open All threads';
  click(jump);
  expect(screen.getByText('TEST RECOVERY KEY')).toBeTruthy();
  expect(done.disabled).toBe(true);
  expect(store.get(settingsModalAtom)).toBeDefined();
  expect(screen.getByRole('status').textContent).toBe('/activity/');
  expect(store.get(detachedDictationErrorAtom)).toBe(failure);

  fireEvent.click(screen.getByRole('checkbox', { name: 'I saved my recovery password' }));
  click('Done');
  click(jump);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('/threads/');
  expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
});
