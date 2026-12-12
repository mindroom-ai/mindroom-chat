import { MatrixEvent } from 'matrix-js-sdk';
import { RelationsEvent } from 'matrix-js-sdk/lib/models/relations';
import { expect, it, vi } from 'vitest';
import { aggregateSubmissionReactions } from './aggregateSubmissionReactions';

const event = (event_id: string, target: string) =>
  new MatrixEvent({
    event_id,
    type: 'm.reaction',
    content: { 'm.relates_to': { rel_type: 'm.annotation', key: '+1', event_id: target } },
  });
const collection = (...members: MatrixEvent[]) => ({
  getSortedAnnotationsByKey: (): [string, Set<MatrixEvent>][] => [['+1', new Set(members)]],
  on: vi.fn(),
  removeListener: vi.fn(),
});
it('merges keys and distinct reactions without changing the redaction target', () => {
  const first = event('$first', '$file');
  const second = event('$second', '$caption');
  const anchor = collection(first);
  const caption = collection(first, second);
  const combined = aggregateSubmissionReactions([anchor, caption]);
  expect([...combined!.getSortedAnnotationsByKey()![0]![1]]).toEqual([first, second]);
  expect(first.getRelation()?.event_id).toBe('$file');
  const listener = vi.fn();
  combined!.on(RelationsEvent.Add, listener);
  expect(caption.on).toHaveBeenCalledWith(RelationsEvent.Add, listener);
});

it('filters a room-known redaction even when there is just one live collection', () => {
  const source = collection(event('$first', '$file'));
  expect(
    aggregateSubmissionReactions([source], [], (id) => id === '$first')?.getSortedAnnotationsByKey()
  ).toEqual([]);
});
