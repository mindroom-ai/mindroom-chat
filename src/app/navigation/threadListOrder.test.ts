import { createClient } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { threadListOrderAt, withThreadListOrder } from './threadListOrder';

const mx = createClient({ baseUrl: 'https://example.org', userId: '@me:example.org' });
const order = [
  { roomId: '!a:example.org', threadId: '$one' },
  { roomId: '!b:example.org', threadId: '$two' },
];

it('keeps IDs out of router state and only reads the latest order for this client', () => {
  const state = withThreadListOrder(mx, { otherState: true }, order);
  expect(state).toEqual({ otherState: true, threadListVisit: expect.any(String) });
  expect(threadListOrderAt(mx, state)).toBe(order);
  expect(threadListOrderAt(mx, undefined)).toBeUndefined();
  const other = createClient({ baseUrl: 'https://example.org', userId: '@other:example.org' });
  expect(threadListOrderAt(other, state)).toBeUndefined();
  const next = withThreadListOrder(mx, undefined, order.slice(1));
  expect(threadListOrderAt(mx, state)).toBeUndefined();
  expect(threadListOrderAt(mx, next)).toEqual(order.slice(1));
});
