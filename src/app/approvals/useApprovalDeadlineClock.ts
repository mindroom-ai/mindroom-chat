import { useEffect } from 'react';
import type { ThreadApprovalRecord } from '../matrix/protocol/threadApprovalModel';
import { parseToolApprovalExpiryTimestamp } from '../matrix/protocol/toolApproval';

export const useApprovalDeadlineClock = (
  records: readonly ThreadApprovalRecord[] | undefined,
  now: number,
  setNow: (now: number) => void,
  includeAutoApproval = true
): void => {
  useEffect(() => {
    const deadlines = records?.flatMap(({ approval }) => {
      const expiry =
        approval.status === 'pending'
          ? parseToolApprovalExpiryTimestamp(approval.expiresAt)
          : includeAutoApproval && approval.autoApproval && !approval.autoApproval.revokedAt
            ? parseToolApprovalExpiryTimestamp(approval.autoApproval.expiresAt)
            : undefined;
      if (expiry === undefined || expiry <= now) return [];
      return [approval.status === 'pending' ? expiry : now + ((expiry - now) % 60_000 || 60_000)];
    });
    if (!deadlines?.length) return undefined;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(1, Math.min(2_147_483_647, Math.min(...deadlines) - Date.now()))
    );
    return () => clearTimeout(timer);
  }, [records, now, setNow, includeAutoApproval]);
};
