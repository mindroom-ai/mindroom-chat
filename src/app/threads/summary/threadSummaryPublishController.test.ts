import React from 'react';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi, type Mock } from 'vitest';
import type { ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import {
  getActiveThreadSummaryInfo,
  useThreadSummaryPublishController,
} from './threadSummaryPublishController';

const makeSummaryEvent = (summaryText: string, generatedAt: string, messageCount: number) =>
  ({
    getContent: () => ({
      msgtype: 'm.notice',
      body: summaryText,
      'io.mindroom.thread_summary': {
        version: 1,
        summary: summaryText,
        generated_at: generatedAt,
        message_count: messageCount,
      },
    }),
  }) as never;

const SummaryPublishHarness = ({
  onStoreThreadSummary,
  threadId,
  threadSummaryInfoMap,
}: {
  onStoreThreadSummary: Mock;
  threadId?: string;
  threadSummaryInfoMap?: Map<string, ThreadSummaryInfo>;
}) => {
  useThreadSummaryPublishController({
    onStoreThreadSummary,
    room: { getThread: () => null },
    thread: null,
    threadEvents: [makeSummaryEvent('Summary', '2026-01-01T00:00:00Z', 1)],
    threadId,
    threadSummaryInfoMap,
  });
  return null;
};

describe('getActiveThreadSummaryInfo', () => {
  it('returns undefined outside a thread route', () => {
    expect(
      getActiveThreadSummaryInfo({
        thread: null,
        threadEvents: [makeSummaryEvent('Summary', '2026-01-01T00:00:00Z', 1)],
        threadId: undefined,
      })
    ).toBeUndefined();
  });

  it('does not publish summaries under a local-echo route id', () => {
    const onStoreThreadSummary = vi.fn();

    act(() => {
      create(
        React.createElement(SummaryPublishHarness, {
          onStoreThreadSummary,
          threadId: '~!room:example.org:txn-root',
        })
      );
    });

    expect(onStoreThreadSummary).not.toHaveBeenCalled();
  });

  it('publishes room summaries through an injected writer without batching support', () => {
    const onStoreThreadSummary = vi.fn();
    const first = { summaryText: 'First title' };
    const second = { summaryText: 'Second title' };
    act(() => {
      create(
        React.createElement(SummaryPublishHarness, {
          onStoreThreadSummary,
          threadSummaryInfoMap: new Map([
            ['$first', first],
            ['$second', second],
          ]),
        })
      );
    });
    expect(onStoreThreadSummary.mock.calls).toEqual([
      ['$first', first],
      ['$second', second],
    ]);
  });

  it('selects the newest summary from active thread sources', () => {
    const older = makeSummaryEvent('Older summary', '2026-01-01T00:00:00Z', 1);
    const newer = makeSummaryEvent('Newer summary', '2026-01-02T00:00:00Z', 2);

    expect(
      getActiveThreadSummaryInfo({
        thread: {
          events: [older],
          timeline: [],
        },
        threadEvents: [newer],
        threadId: '$thread',
      })
    ).toEqual({
      generatedTs: Date.parse('2026-01-02T00:00:00Z'),
      messageCount: 2,
      summaryText: 'Newer summary',
    });
  });
});
