// @vitest-environment jsdom
import { type ComponentPropsWithRef } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApprovalReviewCall } from './ApprovalReviewCall';
import { parseToolApprovalContent } from '../matrix/protocol/toolApproval';
import { ThreadApprovalRecord } from '../matrix/protocol/threadApprovalModel';

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
}));
vi.mock('./ApprovalArguments', () => ({ ApprovalArguments: () => null }));
vi.mock('./ThreadApprovals.css', () => ({
  Call: 'Call',
  Actions: 'Actions',
  Stack: 'Stack',
  Section: 'Section',
  SectionHeader: 'SectionHeader',
  SectionIcon: 'SectionIcon',
  SectionTitle: 'SectionTitle',
  SectionCount: 'SectionCount',
  SectionMeta: 'SectionMeta',
  StatusChip: 'StatusChip',
  StatusChipAttention: 'StatusChipAttention',
  StatusChipDone: 'StatusChipDone',
  Durations: 'Durations',
  DurationRow: 'DurationRow',
  Segmented: 'Segmented',
  Segment: 'Segment',
  SingleCall: 'SingleCall',
  CallsToggle: 'CallsToggle',
  DenyRow: 'DenyRow',
  SectionBody: 'SectionBody',
  SectionTool: 'SectionTool',
  BarTitle: 'BarTitle',
  DialogHeading: 'DialogHeading',
  BarDetail: 'BarDetail',
}));
vi.mock('folds', () => ({
  Button: ({ type, onClick, disabled, children, ref }: ComponentPropsWithRef<'button'>) => (
    <button ref={ref} type={type ?? 'button'} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  Input: 'input',
  Text: 'span',
}));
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
  expect(screen.getAllByRole('button')).toEqual([button('Deny'), button('Approve')]);
  button('Deny').focus();
  fireEvent.click(button('Deny'));
  expect(document.activeElement).toBe(screen.getByRole('textbox'));
  expect(screen.getAllByRole('button')).toEqual([button('Cancel'), button('Confirm deny')]);
  button('Cancel').focus();
  fireEvent.click(button('Cancel'));
  expect(document.activeElement).toBe(button('Deny'));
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
  expect(screen.queryAllByRole('button')).toHaveLength(0);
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
  const any = button('Approve any arguments');
  expect(screen.getAllByRole('button')).toEqual([button('Deny'), exact, any]);
  fireEvent.click(exact);
  fireEvent.click(any);
  expect(mocks.submit.mock.calls).toEqual([
    [scheduled, { status: 'approved', scheduledScope: 'exact_arguments' }],
    [scheduled, { status: 'approved', scheduledScope: 'any_arguments' }],
  ]);
});
