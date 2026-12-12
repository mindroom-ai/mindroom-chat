// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CallTranscriptCard } from '../../../messages/content/CallTranscriptCard';
import { MatrixClientProvider } from '../../../matrix/hooks/useMatrixClient';
import { AGENT, ME, SOURCE, addSpeaker, makeClient, makeRoom, transcript } from './testFixtures';

const { imported, dialog } = vi.hoisted(() => ({ imported: vi.fn(), dialog: vi.fn() }));
vi.mock('./CallTranscriptShareDialog', () => {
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
});
vi.mock('../../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../../test/utils/i18n');
  return {
    useTranslation: () => ({ t: translateFromEn, i18n: { dir: () => 'ltr', language: 'en' } }),
  };
});
afterEach(cleanup);

it('offers a share action only on an expanded, trusted card and loads its dialog only on click', async () => {
  const mx = makeClient();
  const room = makeRoom(mx, SOURCE, 'Source room');
  addSpeaker(room, AGENT, 'Helper');
  const rooms = vi.spyOn(mx, 'getRooms');
  const encryption = vi.spyOn(room, 'hasEncryptionStateEvent');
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
  const { rerender } = render(renderCard(ME));
  expect(screen.getByText('Fallback content')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Share transcript' })).toBeNull();
  rerender(renderCard(AGENT, { ...transcript, turns: [] }));
  const expand = () => fireEvent.click(screen.getByRole('button', { name: /^Transcript/ }));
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
