// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { ApprovalDecisionControls } from './ApprovalDecisionControls';
import { ApprovalReviewCall } from './ApprovalReviewCall';
import { Button } from '../ui/kit/Button.css';
import { parseToolApprovalContent } from '../matrix/protocol/toolApproval';
import { ThreadApprovalRecord } from '../matrix/protocol/threadApprovalModel';
import { UnsavedAnswersContext, createUnsavedAnswers } from '../navigation/unsavedMessageAnswers';

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
}));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => ({}) }));
const record = (id: string): ThreadApprovalRecord => ({
  eventId: id,
  sender: '@router:example.org',
  wireStatus: 'pending',
  approval: parseToolApprovalContent('io.mindroom.tool_approval', {
    approval_id: id,
    tool_name: 'invite',
    agent_name: 'assistant',
    arguments: { user: id },
    status: 'pending',
    requested_at: '2026-09-12T12:00:00Z',
    expires_at: '2999-09-12T12:00:00Z',
    approver_user_id: '@alice:example.org',
  })!,
});
afterEach(() => {
  cleanup();
  mocks.submit.mockReset();
});

const renderCalls = (records: ThreadApprovalRecord[], submitted = false) =>
  render(
    <>
      {records.map((item, index) => (
        <ApprovalReviewCall
          key={item.eventId}
          record={item}
          index={index}
          userId="@alice:example.org"
          action={submitted ? { kind: 'decision', status: 'submitted' } : undefined}
          now={Date.now()}
          submit={mocks.submit}
        />
      ))}
    </>
  );

it('moves focus into the denial reason and restores the Deny trigger on cancel', () => {
  renderCalls([record('$one')]);
  const button = (name: string) => screen.getByRole('button', { name });
  expect(screen.getAllByRole('button')).toEqual([
    button('Show all arguments 1'),
    button('Deny'),
    button('Approve'),
  ]);
  button('Deny').focus();
  fireEvent.click(button('Deny'));
  expect(document.activeElement).toBe(screen.getByRole('textbox'));
  expect(screen.getAllByRole('button')).toEqual([
    button('Show all arguments 1'),
    button('Cancel'),
    button('Confirm deny'),
  ]);
  button('Cancel').focus();
  fireEvent.click(button('Cancel'));
  expect(document.activeElement).toBe(button('Deny'));
});

it('reports a denial draft only on the inline card and clears the report on cancel', () => {
  const store = createStore();
  const work = createUnsavedAnswers();
  const controls = (index?: number) => (
    <Provider store={store}>
      <UnsavedAnswersContext value={work}>
        <ApprovalDecisionControls
          record={record('$one')}
          userId="@alice:example.org"
          now={Date.now()}
          action={undefined}
          submit={mocks.submit}
          index={index}
        />
      </UnsavedAnswersContext>
    </Provider>
  );
  const { rerender } = render(controls());
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Wrong workspace' } });
  expect(store.get(work)).toHaveLength(1);
  rerender(controls(0));
  expect(store.get(work)).toHaveLength(0);
  rerender(controls());
  expect(store.get(work)).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(store.get(work)).toHaveLength(0);
});

it('keeps the denial reason mounted in the argument controls when toggling the details', () => {
  renderCalls([record('$one')]);
  const show = screen.getByRole('button', { name: 'Show all arguments 1' });
  const deny = screen.getByRole('button', { name: 'Deny' });
  expect(deny.parentElement?.parentElement).toBe(show.parentElement);
  fireEvent.click(deny);
  const reason = screen.getByRole<HTMLInputElement>('textbox');
  fireEvent.change(reason, { target: { value: 'Wrong workspace' } });

  fireEvent.click(show);
  const hide = screen.getByRole('button', { name: 'Hide arguments' });
  expect(screen.getByRole('textbox')).toBe(reason);
  expect(reason.value).toBe('Wrong workspace');

  fireEvent.click(hide);
  expect(screen.getByRole('textbox')).toBe(reason);
  expect(reason.value).toBe('Wrong workspace');
});

it('lets the same review approve one call and deny another with its own reason', () => {
  const one = record('$one');
  const two = record('$two');
  const { container } = renderCalls([one, two]);
  const first = within(container.querySelector<HTMLElement>('[data-approval-id="$one"]')!);
  const second = within(container.querySelector<HTMLElement>('[data-approval-id="$two"]')!);
  fireEvent.click(first.getByRole('button', { name: 'Approve' }));
  expect(mocks.submit).toHaveBeenNthCalledWith(1, one, { status: 'approved' });
  fireEvent.click(second.getByRole('button', { name: 'Deny' }));
  fireEvent.change(second.getByRole('textbox'), { target: { value: 'Wrong workspace' } });
  fireEvent.click(second.getByRole('button', { name: 'Confirm deny' }));
  expect(mocks.submit).toHaveBeenNthCalledWith(2, two, {
    status: 'denied',
    reason: 'Wrong workspace',
  });
});

it('removes individual actions while the submitted call awaits its Matrix decision', () => {
  renderCalls([record('$one')], true);
  expect(screen.getAllByRole('button')).toEqual([
    screen.getByRole('button', { name: 'Show all arguments 1' }),
  ]);
  expect(screen.getByRole('status').textContent).toContain('Submitted');
});
it('offers exact and any-arguments approval for a scheduled call', () => {
  const scheduled: ThreadApprovalRecord = {
    ...record('$scheduled'),
    approval: parseToolApprovalContent('io.mindroom.tool_approval', {
      approval_id: 'scheduled-approval:task-1',
      tool_name: 'post_slack_message',
      agent_name: 'assistant',
      arguments: { channel: 'U123' },
      status: 'pending',
      requested_at: '2026-10-03T22:00:00Z',
      expires_at: '2999-10-04T13:00:00Z',
      approver_user_id: '@alice:example.org',
      approval_target: 'scheduled_call',
      scheduled_task_id: 'task-1',
      scheduled_for: '2999-10-04T13:00:00+00:00',
      scheduled_window_seconds: 900,
      scheduled_scope_options: ['exact_arguments', 'any_arguments'],
    })!,
  };
  renderCalls([scheduled]);
  const button = (name: string) => screen.getByRole('button', { name });
  const exact = button('Approve this exact call');
  const deny = button('Deny');
  const any = screen.getByRole('button', {
    name: 'Approve any arguments',
    description:
      'Any arguments lets the agent make one post_slack_message call with whatever it decides, within 15 minutes of the scheduled time.',
  });
  for (const [action, tone] of [
    [exact, 'primary'],
    [any, 'warning'],
    [deny, 'critical'],
  ] as const) {
    expect(action.className.split(' ')).toEqual(
      expect.arrayContaining(Button({ tone, size: 'md', fill: 'Soft' }).split(' '))
    );
  }
  expect(screen.getAllByRole('button')).toEqual([button('Show all arguments 1'), deny, exact, any]);
  fireEvent.click(exact);
  fireEvent.click(any);
  expect(mocks.submit.mock.calls).toEqual([
    [scheduled, { status: 'approved', scheduledScope: 'exact_arguments' }],
    [scheduled, { status: 'approved', scheduledScope: 'any_arguments' }],
  ]);
});
