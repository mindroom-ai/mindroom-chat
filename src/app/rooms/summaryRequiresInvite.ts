import { JoinRule } from 'matrix-js-sdk';
import { Membership } from '../matrix/types/room';

/** Whether the summary describes an invite-only rule without already reporting an invite. */
export const summaryRequiresInvite = (
  rule: string | undefined,
  membership: string | undefined
): boolean =>
  membership !== Membership.Invite && (rule === JoinRule.Invite || rule === JoinRule.Private);
