// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Provider } from 'jotai';
import { EventType, RoomStateEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../../matrix/hooks/useMatrixClient';
import type { CallTranscript } from '../../../matrix/protocol/callTranscript';
import { MAX_EVENT_CONTENT_BYTES } from '../../../matrix/protocol/longText';
import { uploadLongTextSidecar } from '../../../matrix/send/longTextSidecarUpload';
import CallTranscriptShareDialog from './CallTranscriptShareDialog';
import { ExcerptPreview } from './ExcerptPreview';
import {
  FIRST,
  ME,
  SECOND,
  SOURCE,
  addSpeaker,
  makeClient,
  makeRoom,
  seedState,
  transcript,
} from './testFixtures';

vi.mock('../../../ui/Modal500', () => ({
  Modal500: ({ children, closeDisabled }: { children: ReactNode; closeDisabled: boolean }) => (
    <div role="dialog" data-close-disabled={String(closeDisabled)}>
      {children}
    </div>
  ),
}));
vi.mock('../../../matrix/send/longTextSidecarUpload');
const upload = vi.mocked(uploadLongTextSidecar);
beforeEach(() => upload.mockReset());
afterEach(cleanup);

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const turn = (number: number) =>
  screen.getByRole<HTMLInputElement>('checkbox', { name: new RegExp(`^Turn ${number}:`) });
const previews = () => Array.from(document.querySelectorAll('[data-call-excerpt-preview]'));

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const setup = (data: CallTranscript = { ...transcript, moreTurns: 2 }, duplicateNames = false) => {
  const mx = makeClient();
  const source = makeRoom(mx, SOURCE, 'Source room');
  const first = makeRoom(mx, FIRST, duplicateNames ? 'General' : 'First destination');
  makeRoom(mx, SECOND, duplicateNames ? 'General' : 'Second destination');
  if (duplicateNames) seedState(first, 'm.room.canonical_alias', { alias: '#desk:example.org' });
  const send = vi.spyOn(mx, 'sendMessage').mockResolvedValue({ event_id: '$excerpt' });
  const requestClose = vi.fn();
  const dialog = (client = mx, shownTranscript = data) => (
    <Provider>
      <MatrixClientProvider value={client}>
        <CallTranscriptShareDialog
          sourceRoom={source}
          transcript={shownTranscript}
          requestClose={requestClose}
        />
      </MatrixClientProvider>
    </Provider>
  );
  const { rerender } = render(dialog());
  return { rerender, mx, source, send, requestClose, dialog };
};

it('edits a split by turn index, holds the exact review until confirmation, and retries only the failed excerpt', async () => {
  const { send } = setup();
  expect(
    screen.getAllByRole<HTMLInputElement>('checkbox').every((checkbox) => checkbox.checked)
  ).toBe(true);
  expect(screen.getByText('2 more turns are not available to share.')).toBeTruthy();
  expect(button('Review excerpts').disabled).toBe(true);
  click('Clear');
  fireEvent.click(turn(1));
  fireEvent.click(turn(3), { shiftKey: true });
  expect(turn(2).checked).toBe(true);
  expect(turn(4).checked).toBe(false);
  const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Title' });
  expect(title.id).not.toBe('');
  expect(title.labels?.[0]?.htmlFor).toBe(title.id);
  fireEvent.change(title, { target: { value: 'Plan' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Intro note (optional)' }), {
    target: { value: 'For review.' },
  });
  click('First destination');
  click('Add excerpt');
  expect(turn(1).checked).toBe(false);
  expect(button('Review excerpts').disabled).toBe(true);
  click('Select unassigned turns');
  expect(turn(1).checked).toBe(false);
  expect(turn(4).checked).toBe(true);
  click('Second destination');
  fireEvent.click(screen.getByRole('tab', { name: 'Plan' }));
  expect(turn(2).checked).toBe(true);
  expect(button('First destination').getAttribute('aria-pressed')).toBe('true');
  const composePreview = previews()[0]?.innerHTML;
  click('Review excerpts');
  expect(screen.getByRole('heading', { name: 'Destination: First destination' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Destination: Second destination' })).toBeTruthy();
  expect(previews()).toHaveLength(2);
  expect(previews()[0]?.innerHTML).toBe(composePreview);
  expect(previews()[0]?.textContent).toContain('For review.');
  expect(previews()[0]?.textContent).not.toContain('Closing point');
  expect(previews()[1]?.textContent).toContain('Closing point');
  expect(send).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();

  const first = deferred<{ event_id: string }>();
  const accepted = new Set<string>();
  send.mockReturnValueOnce(first.promise).mockImplementation(async (_roomId, _content, txnId) => {
    if (typeof txnId !== 'string') throw new Error('Missing transaction ID');
    if (accepted.has(txnId)) return { event_id: '$second' };
    accepted.add(txnId);
    throw new Error('Response lost after accepting the event');
  });
  click('Confirm and share');
  expect(screen.getByRole('dialog').getAttribute('data-close-disabled')).toBe('true');
  expect(button('Close').disabled).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  await act(async () => first.resolve({ event_id: '$first' }));
  expect(screen.getByText('Sent')).toBeTruthy();
  expect(screen.getByText('Could not send the excerpt. You can retry it.')).toBeTruthy();
  expect(button('Close').disabled).toBe(false);
  expect(send.mock.calls.map(([id]) => id)).toEqual([FIRST, SECOND]);
  expect(send.mock.calls[0]?.[1]).toMatchObject({ formatted_body: composePreview });
  await act(async () => {
    click('Retry failed');
  });
  expect(screen.getAllByText('Sent')).toHaveLength(2);
  expect(send.mock.calls.map(([id]) => id)).toEqual([FIRST, SECOND, SECOND]);
  expect(send.mock.calls[1]?.[1]).toBe(send.mock.calls[2]?.[1]);
  expect(send.mock.calls[1]?.[2]).not.toBe(send.mock.calls[0]?.[2]);
  expect(send.mock.calls[2]?.[2]).toBe(send.mock.calls[1]?.[2]);
  expect(accepted.size).toBe(1);
  expect(screen.queryByRole('button', { name: 'Open room' })).toBeNull();
});

it('keeps the original turns and selection when the open transcript is edited and shortened', () => {
  const { rerender, mx, dialog } = setup();
  click('Clear');
  fireEvent.click(turn(1));
  fireEvent.click(turn(4));
  click('First destination');
  const preview = previews()[0]?.innerHTML;

  rerender(
    dialog(mx, {
      ...transcript,
      turns: [{ sender: ME, text: 'Replacement point' }],
    })
  );

  expect(screen.getAllByRole('checkbox')).toHaveLength(4);
  expect(turn(1).checked).toBe(true);
  expect(turn(2).checked).toBe(false);
  expect(turn(3).checked).toBe(false);
  expect(turn(4).checked).toBe(true);
  expect(screen.queryByText('Replacement point')).toBeNull();
  expect(previews()[0]?.innerHTML).toBe(preview);
  click('Review excerpts');
  expect(screen.getByText('2 more turns are not available to share.')).toBeTruthy();
  expect(previews()[0]?.innerHTML).toBe(preview);
  expect(previews()[0]?.textContent).toContain('Opening point');
  expect(previews()[0]?.textContent).toContain('Closing point');
});

it('restores focus to the active excerpt tab when returning from review', () => {
  setup();
  click('First destination');
  click('Add excerpt');
  click('Select all');
  click('Second destination');
  click('Review excerpts');

  const back = button('Back to editing');
  back.focus();
  fireEvent.click(back);
  expect(document.activeElement).toBe(
    screen.getByRole('tab', { name: 'Excerpt 2', selected: true })
  );
});

it('keeps both drafts editable and sends nothing when a reviewed destination loses permission', async () => {
  const { mx, send } = setup();
  const second = mx.getRoom(SECOND)!;
  const changeSendPower = (minimum: number) => {
    seedState(second, EventType.RoomPowerLevels, { events_default: minimum });
    return second.currentState.getStateEvents(EventType.RoomPowerLevels, '')!;
  };
  const notifySendPowerChange = (minimum: number) =>
    act(() => {
      mx.emit(RoomStateEvent.Events, changeSendPower(minimum), second.currentState, null);
    });
  const reviewStatuses = () => screen.getAllByRole('status').map((status) => status.textContent);
  const permissionErrors = [
    '',
    'The connection or room permissions have changed. Check your access and try again.',
  ];

  fireEvent.click(turn(4));
  click('First destination');
  click('Add excerpt');
  click('Select unassigned turns');
  click('Second destination');
  click('Review excerpts');
  const confirm = button('Confirm and share');
  expect(confirm.disabled).toBe(false);

  notifySendPowerChange(50);
  expect(confirm.disabled).toBe(true);
  expect(reviewStatuses()).toEqual(permissionErrors);

  notifySendPowerChange(0);
  expect(confirm.disabled).toBe(false);
  expect(reviewStatuses()).toEqual(['', '']);
  // Change SDK state without notifying the dialog, so the click must recheck both destinations.
  changeSendPower(50);
  expect(confirm.disabled).toBe(false);
  await act(async () => fireEvent.click(confirm));
  expect(send).not.toHaveBeenCalled();
  expect(confirm.disabled).toBe(true);
  expect(reviewStatuses()).toEqual(permissionErrors);

  click('Back to editing');
  notifySendPowerChange(0);
  expect(screen.getByRole('tab', { name: 'Excerpt 2', selected: true })).toBeTruthy();
  expect(turn(1).checked).toBe(false);
  expect(turn(4).checked).toBe(true);
  expect(button('Second destination').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('tab', { name: 'Excerpt 1' }));
  expect(turn(1).checked).toBe(true);
  expect(turn(4).checked).toBe(false);
  expect(button('First destination').getAttribute('aria-pressed')).toBe('true');
});

it('shows the same unique destination labels in the picker and review, not in the sent content', async () => {
  const { send } = setup(undefined, true);
  const first = 'General (#desk:example.org)';
  const second = `General (${SECOND})`;
  expect(button(first)).toBeTruthy();
  click(second);
  click('Review excerpts');
  expect(screen.getByRole('heading', { name: `Destination: ${second}` })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: `Destination: ${first}` })).toBeNull();
  await act(async () => click('Confirm and share'));
  expect(send).toHaveBeenCalledTimes(1);
  const [roomId, content] = send.mock.calls[0]!;
  expect(roomId).toBe(SECOND);
  expect(JSON.stringify(content)).not.toMatch(/General|example\.org/);
});

it('refreshes the editor and preview when the source room state changes in place', () => {
  const { mx, source } = setup({
    ...transcript,
    moreTurns: 0,
    turns: [{ sender: ME, text: 'Mention Project Juniper.' }],
  });
  expect(screen.getByRole('checkbox', { name: 'Turn 1: Reader' })).toBeTruthy();
  expect(previews()[0]?.textContent).toContain('Reader: Mention Project Juniper.');

  act(() => {
    addSpeaker(source, ME, 'Robin');
    seedState(source, EventType.RoomName, { name: 'Project Juniper' });
    const nameEvent = source.currentState.getStateEvents(EventType.RoomName, '')!;
    mx.emit(RoomStateEvent.Events, nameEvent, source.currentState, null);
  });
  expect(screen.getByRole('checkbox', { name: 'Turn 1: Robin' })).toBeTruthy();
  expect(previews()[0]?.textContent).toContain('Robin: Mention [redacted].');
});

it.each([
  ['ltr', 'ArrowRight'],
  ['rtl', 'ArrowLeft'],
])(
  'navigates %s tabs by layout direction even with mixed-direction titles',
  (direction, forwardKey) => {
    setup();
    click('Add excerpt');
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), {
      target: { value: 'ملاحظات' },
    });
    click('Add excerpt');

    // jsdom does not compute auto/inherited CSS directions, so model the browser's values here.
    screen.getByRole('tablist').style.direction = direction;
    const [first, second, third] = screen.getAllByRole('tab');
    expect(second?.textContent).toBe('ملاحظات');
    expect(screen.getAllByRole('tab').map((tab) => tab.dir)).toEqual(['auto', 'auto', 'auto']);
    first!.style.direction = 'ltr';
    second!.style.direction = 'rtl';
    first!.focus();
    fireEvent.keyDown(first!, { key: forwardKey });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second!, { key: forwardKey });
    expect(document.activeElement).toBe(third);
    expect(third!.getAttribute('aria-selected')).toBe('true');
  }
);

it('discloses oversized text, uploads only after confirmation, and abandons delivery on a client change', async () => {
  const data = {
    ...transcript,
    moreTurns: 0,
    turns: [
      { ...transcript.turns[0]!, text: `${'A'.repeat(MAX_EVENT_CONTENT_BYTES)} final words` },
    ],
  };
  const { dialog, rerender, requestClose, send } = setup(data);
  expect(screen.getByText(/full text attached/)).toBeTruthy();
  expect(previews()[0]?.textContent).toContain('final words');
  expect(screen.getByText(/A{10}.*…$/).textContent).not.toContain('final words');
  click('First destination');
  click('Review excerpts');
  expect(screen.getByText(/full text attached/)).toBeTruthy();
  expect(upload).not.toHaveBeenCalled();
  const pending = deferred<Record<string, unknown>>();
  upload.mockReturnValueOnce(pending.promise);
  click('Confirm and share');
  expect(upload).toHaveBeenCalledTimes(1);
  rerender(dialog(makeClient()));
  expect(requestClose).toHaveBeenCalledTimes(1);
  await act(async () => pending.resolve({ msgtype: 'm.file', body: 'Preview' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('renders the canonical HTML without changing it or navigating preview links', () => {
  const formatted = '<p>Documentation: <a href="https://example.org/guide">Guide</a></p>';
  render(
    <ExcerptPreview
      content={{
        msgtype: 'm.text',
        body: 'Documentation: Guide',
        format: 'org.matrix.custom.html',
        formatted_body: formatted,
        'm.mentions': {},
      }}
    />
  );
  expect(previews()[0]?.innerHTML).toBe(formatted);
  expect(fireEvent.click(screen.getByRole('link', { name: 'Guide' }))).toBe(false);
});
