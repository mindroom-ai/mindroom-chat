// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { PendingSubmissionPane } from './PendingSubmissionPane';
import * as css from './PendingSubmissionPane.css';
import { clearPendingSubmission, publishPendingSubmission } from './pendingSubmissions';

const submissionId = 'pending-notes';
const actionNames = ['Retry', 'Send text only', 'Cancel'];

function renderFailedSubmission(pane?: { dismiss: () => void; promote: () => boolean }) {
  const store = createStore();
  const mx = { getRoom: () => ({ name: 'Field reports' }) } as unknown as MatrixClient;
  const actions = { retry: vi.fn(), sendTextOnly: vi.fn(), cancel: vi.fn() };
  onTestFinished(() => clearPendingSubmission(mx, submissionId));
  publishPendingSubmission(
    store,
    mx,
    {
      submissionId,
      origin: 'room',
      roomId: '!reports:example.org',
      composerContext: { roomId: '!drafts:example.org' },
      mode: pane ? 'auto-thread-upload-root' : 'room',
      captionPreview: 'Notes from the afternoon visit',
      orderedFiles: [new File(['notes'], 'visit.txt')],
      phase: 'failed',
      firstSendStarted: false,
      canSendTextOnly: true,
      ...actions,
    },
    { onAccountExit: vi.fn() }
  );
  const view = render(
    <Provider store={store}>
      <PendingSubmissionPane
        mx={mx}
        submissionId={submissionId}
        composerRoomId="!drafts:example.org"
        pane={pane}
      />
    </Provider>
  );
  return { ...view, ...actions };
}

afterEach(cleanup);

it('keeps recovery actions in the composer row beside its status and destination', () => {
  const { getByRole, getByText, queryByRole, retry } = renderFailedSubmission();
  const status = getByRole('status');
  expect(status.textContent).toBe('Message failed to send');
  expect(status.closest('[data-pending-submission="row"]')).not.toBeNull();
  expect(queryByRole('heading')).toBeNull();

  const top = status.closest<HTMLElement>(`.${css.RowTop}`)!;
  expect(within(top).getByText('Post to Field reports')).toBeTruthy();
  for (const name of actionNames) expect(within(top).getByRole('button', { name })).toBeTruthy();
  expect(top.contains(getByText('visit.txt'))).toBe(false);
  fireEvent.click(within(top).getByRole('button', { name: 'Retry' }));
  expect(retry).toHaveBeenCalledOnce();
});

it('puts Back in the pane header and recovery actions outside the scrolling content', () => {
  const dismiss = vi.fn();
  const { getByRole, getByText } = renderFailedSubmission({ dismiss, promote: () => false });
  const title = getByRole('heading', { name: 'Starting thread', level: 2 });
  expect(title.closest('[data-pending-submission="thread"]')).not.toBeNull();
  fireEvent.click(within(title.closest('header')!).getByRole('button', { name: 'Back' }));
  expect(dismiss).toHaveBeenCalledWith(submissionId);

  const body = getByRole('status').closest<HTMLElement>(`.${css.ScrollableBody}`)!;
  expect(within(body).getByText('Post to Field reports')).toBeTruthy();
  expect(within(body).getByText('Notes from the afternoon visit')).toBeTruthy();
  expect(body.contains(getByText('visit.txt'))).toBe(true);
  for (const name of actionNames) expect(body.contains(getByRole('button', { name }))).toBe(false);
});
