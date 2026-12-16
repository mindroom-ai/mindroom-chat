import { vi } from 'vitest';
import type { MessageEditDraft } from '../useMessageEditDraft';

export const makeEditDraft = (onDone: () => void = vi.fn()): MessageEditDraft => ({
  document: {},
  status: 'editing',
  setStatus: vi.fn(),
  onDone,
});
