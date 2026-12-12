// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AGENT, ME, SOURCE, addSpeaker, makeClient, makeRoom, transcript } from './testFixtures';

const imported = vi.fn();
const dialog = vi.fn();
const mockDialog = () => {
  imported();
  return {
    default: (props: { opener?: HTMLButtonElement; requestClose: () => void }) => {
      dialog(props.opener);
      return (
        <div role="dialog">
          <button type="button" onClick={props.requestClose}>
            Close mock dialog
          </button>
        </div>
      );
    },
  };
};
vi.mock('../../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));
// jsdom lays nothing out, so focus-trap finds no tabbable node.
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../../test/utils/i18n');
  return {
    useTranslation: () => ({ t: translateFromEn, i18n: { dir: () => 'ltr', language: 'en' } }),
  };
});
beforeEach(() => {
  vi.resetModules();
  imported.mockClear();
  dialog.mockClear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const setup = async () => {
  const { CallTranscriptCard } = await import('../../../messages/content/CallTranscriptCard');
  const { MatrixClientProvider } = await import('../../../matrix/hooks/useMatrixClient');
  const mx = makeClient();
  const room = makeRoom(mx, SOURCE, 'Source room');
  addSpeaker(room, AGENT, 'Helper');
  const renderCard = (sender: string, data = transcript, roomId: string | undefined = SOURCE) => (
    <MatrixClientProvider value={mx}>
      <CallTranscriptCard
        transcript={data}
        sender={sender}
        roomId={roomId}
        fallback="Fallback content"
        linkifyOpts={{}}
      />
    </MatrixClientProvider>
  );
  return { mx, room, renderCard };
};

const expand = () => fireEvent.click(screen.getByRole('button', { name: /^Transcript/ }));

it('offers a share action only on an expanded, trusted card and loads its dialog only on click', async () => {
  vi.doMock('./CallTranscriptShareDialog', mockDialog);
  const { mx, room, renderCard } = await setup();
  const rooms = vi.spyOn(mx, 'getRooms');
  const encryption = vi.spyOn(room, 'hasEncryptionStateEvent');
  const { rerender } = render(renderCard(ME));
  expect(screen.getByText('Fallback content')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Share transcript' })).toBeNull();
  rerender(renderCard(AGENT, { ...transcript, turns: [] }));
  expand();
  expect(screen.queryByRole('button', { name: 'Share transcript' })).toBeNull();
  rerender(
    renderCard(AGENT, { ...transcript, turns: [transcript.turns[2]!] }, '!missing:example.org')
  );
  expect(screen.queryByRole('button', { name: 'Share transcript' })).toBeNull();
  expand();
  rerender(renderCard(AGENT, { ...transcript, moreTurns: 1 }));
  expect(screen.queryByRole('button', { name: 'Share transcript' })).toBeNull();
  expand();
  const trigger = screen.getByRole('button', { name: 'Share transcript' });
  expect(trigger.hasAttribute('aria-expanded')).toBe(false);
  expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
  expect(
    trigger.parentElement?.previousElementSibling?.hasAttribute('data-call-transcript-more-turns')
  ).toBe(true);
  expect(rooms).not.toHaveBeenCalled();
  expect(encryption).not.toHaveBeenCalled();
  expect(imported).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(trigger);
  });
  await screen.findByRole('dialog');
  expect(imported).toHaveBeenCalledTimes(1);
  expect(dialog).toHaveBeenCalledWith(trigger);
  fireEvent.click(screen.getByRole('button', { name: 'Close mock dialog' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the transcript visible when loading the dialog fails and lets the user close or retry', async () => {
  vi.doMock('./CallTranscriptShareDialog', () => {
    throw new TypeError('Failed to fetch dynamically imported module');
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { renderCard } = await setup();
  render(renderCard(AGENT));
  expand();
  const trigger = screen.getByRole('button', { name: 'Share transcript' });
  const openUnavailable = async () => {
    await act(async () => fireEvent.click(trigger));
    expect(await screen.findByRole('dialog', { name: 'Split and share transcript' })).toBeTruthy();
    expect(
      screen.getByText("This couldn't load. Check your connection and try again.")
    ).toBeTruthy();
    expect(screen.getByText('Discussion point')).toBeTruthy();
  };
  await openUnavailable();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('Discussion point')).toBeTruthy();

  await openUnavailable();
  vi.doMock('./CallTranscriptShareDialog', mockDialog);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
  expect(await screen.findByRole('button', { name: 'Close mock dialog' })).toBeTruthy();
  expect(dialog).toHaveBeenCalledWith(trigger);
});
