import { toRem } from 'folds';

/** Quiet Glass corners by role, at 100% Page Zoom. */
export const corner = {
  control: toRem(8),
  row: toRem(10),
  field: toRem(12),
  card: toRem(12),
  // Outer corners shared by the editor, its stacked panels, and conversation strips such as meeting capture.
  composer: toRem(16),
  panel: toRem(18),
  dialog: toRem(20),
} as const;
