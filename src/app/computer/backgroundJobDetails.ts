import { isRecord } from '../lib/isRecord';

const STATUSES = [
  'running',
  'awaiting_approval',
  'cancel_requested',
  'completed',
  'failed',
  'cancelled',
  'denied',
  'interrupted',
] as const;

export type BackgroundJobStatus = (typeof STATUSES)[number];

export const parseBackgroundJobStatus = (
  value: unknown,
  jobId: string
): BackgroundJobStatus | null => {
  if (!isRecord(value) || value.job_id !== jobId || value.tool !== 'shell') return null;
  return STATUSES.find((status) => status === value.status) ?? null;
};
