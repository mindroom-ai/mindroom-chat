// @vitest-environment jsdom
import { M_POLL_START, type IEvent } from 'matrix-js-sdk';
import { act, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {
  alice,
  bob,
  end,
  event,
  pollId,
  setupPoll,
  vote,
} from '../../event-store/polls/__tests__/pollTestFixtures';
import { buildPollEditContent, buildPollStartContent } from '../../event-store/polls/pollProtocol';
import type { PollDraft } from '../../event-store/polls/pollTypes';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { PollCard } from './PollCard';

it('shows and tallies the latest readable options even after the first authorized close', async () => {
  // Mirrors the backend's test_closed_poll_uses_only_edits_before_first_authorized_end.
  // The backend keeps Pizza as the winner; Chat shows the late options and tallies zero votes.
  const { mx, room } = setupPoll();
  vi.spyOn(mx, 'getRoom').mockReturnValue(room);
  const type = M_POLL_START.name;
  const pizza = { id: 'a', text: 'Pizza' };
  const tacos = { id: 'b', text: 'Tacos' };
  const draft: PollDraft = {
    question: 'Lunch?',
    kind: 'disclosed',
    maxSelections: 1,
    answers: [pizza, tacos, { id: 'c', text: 'Soup' }],
  };
  const before = { ...draft, question: 'Dinner?' };
  const after = { ...before, answers: [{ id: 'd', text: 'Pasta' }, tacos], maxSelections: 2 };
  const root = event({
    event_id: pollId,
    sender: alice,
    origin_server_ts: 10,
    type,
    content: buildPollStartContent(draft, type),
  });
  const edit = (event_id: string, origin_server_ts: number, next: PollDraft) =>
    event({
      ...root.event,
      event_id,
      origin_server_ts,
      content: buildPollEditContent(type, pollId, next),
    });
  const relations = [
    end('$later', alice, 15),
    end('$end', alice, 13),
    end('$fake', bob, 11),
    vote('$vote', bob, 12, ['a']),
  ];
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({
    chunk: relations.map(({ event: raw }) => raw as IEvent),
  });
  const timelineSet = room.getUnfilteredTimelineSet();
  const cache = (replacement: ReturnType<typeof event>) =>
    room.relations.aggregateChildEvent(replacement, timelineSet, root);
  const card = () => (
    <MatrixClientProvider value={mx}>
      <PollCard
        mEvent={root}
        content={getLatestMessageContent(root, getEditedEvent(pollId, root, timelineSet))}
      />
    </MatrixClientProvider>
  );

  await cache(edit('$a-edit', 13, before));
  const view = render(card());
  expect(view.getByRole('heading', { name: 'Dinner?' })).toBeTruthy();
  await view.findByRole('radio', { name: 'Pizza', description: '1 vote · 100% · Winner' });

  await act(async () => {
    await cache(edit('$edit', 14, after));
    await cache(edit('$z-edit', 13, after));
  });
  view.rerender(card());
  expect(view.queryByText('Pizza')).toBeNull();
  expect(view.getByRole('checkbox', { name: 'Pasta', description: '0 votes · 0%' })).toBeTruthy();
  expect(view.getByRole('checkbox', { name: 'Tacos', description: '0 votes · 0%' })).toBeTruthy();
  expect(view.queryByRole('button', { name: 'View voters' })).toBeNull();
});
