import { expect, it } from 'vitest';
import { toolHandoffJobId } from './toolTrace';

const complete = (background_job_id: unknown) => ({
  type: 'tool_call_completed',
  background_job_id,
});
const id = '0123456789abcdef';

it.each([id, id.repeat(4)])('accepts the full opaque job ID %s only on completion', (jobId) => {
  expect(toolHandoffJobId(complete(jobId))).toBe(jobId);
  expect(toolHandoffJobId({ ...complete(jobId), type: 'tool_call_started' })).toBeUndefined();
});

it.each([
  undefined,
  123,
  '01234567',
  '0'.repeat(17),
  id.toUpperCase(),
  ` ${id}`,
  `${id.slice(1)}\n`,
])('ignores a malformed handoff ID %s', (value) =>
  expect(toolHandoffJobId(complete(value))).toBeUndefined()
);
