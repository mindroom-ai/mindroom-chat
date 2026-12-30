// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { SilentRunBreak } from './SilentRunAuditCard';

const reasoningChunk = vi.hoisted(() => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
});
vi.mock('../messages/agent-run/Reasoning', async () => {
  await reasoningChunk.promise;
  return {
    ReplyReasoning: ({ children }: { children: ReactNode }) => (
      <>
        <p>The reasoning chunk has loaded.</p>
        {children}
      </>
    ),
  };
});

it('keeps the same open tool drawer when lazy quiet reasoning arrives', async () => {
  render(
    <SilentRunBreak
      runs={[
        {
          id: '$quiet-tool-drawer',
          sender: '@mindroom_fixture:example.org',
          startedAt: undefined,
          endedAt: Date.UTC(2026, 10, 1),
          outcome: 'no_report',
          truncated: false,
          content: {
            'io.mindroom.tool_trace': {
              version: 2,
              events: [
                {
                  type: 'tool_call_completed',
                  tool_name: 'sample_lookup',
                  result_preview: 'Sample tool result',
                },
              ],
            },
          },
        },
      ]}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: /nothing to report/i }));
  const tool = screen.getByRole('button', { name: /sample_lookup/ });
  fireEvent.click(tool);
  const result = screen.getByText('Sample tool result');
  expect(screen.queryByText('The reasoning chunk has loaded.')).toBeNull();
  await act(async () => reasoningChunk.resolve());
  expect(await screen.findByText('The reasoning chunk has loaded.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /sample_lookup/ })).toBe(tool);
  expect(tool.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Sample tool result')).toBe(result);
});
