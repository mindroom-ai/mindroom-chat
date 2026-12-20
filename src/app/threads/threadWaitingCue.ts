import { IconAlertCircle, IconHelpCircle } from '@tabler/icons-react';
import type { ThreadWaitingKind } from '../event-store/threads/threadWorkflow';

export const THREAD_WAITING_CUES = {
  approval: {
    Icon: IconAlertCircle,
    labelKey: 'mindroomUi.messages.threadApprovalControls.waitingForApproval',
  },
  question: { Icon: IconHelpCircle, labelKey: 'threadNav.live.waitingForAnswer' },
} as const satisfies Record<ThreadWaitingKind, { Icon: typeof IconAlertCircle; labelKey: string }>;
