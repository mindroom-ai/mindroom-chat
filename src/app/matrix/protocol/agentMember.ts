import { getMxIdLocalPart } from '../matrix';

export type AgentMember = {
  userId: string;
  name?: string;
  getMxcAvatarUrl?: () => string | undefined;
};

// MindRoom names agent accounts mindroom_<agent>, or mindroom_<agent>_<namespace> where the
// namespace is 4-32 lowercase letters and digits. Prefix matching would mistake
// mindroom_assistant_pro for the account of `assistant`.
const NAMESPACE = '[a-z0-9]{4,32}';

export const agentMember = (
  room: { getJoinedMembers: () => AgentMember[] } | null | undefined,
  agentName: string
): AgentMember | undefined => {
  const base = `mindroom_${agentName.toLowerCase()}`;
  const namespaced = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_${NAMESPACE}$`);
  const members = room?.getJoinedMembers() ?? [];
  const localpart = (userId: string) => (getMxIdLocalPart(userId) ?? '').toLowerCase();
  return (
    members.find((item) => localpart(item.userId) === base) ??
    members.find((item) => namespaced.test(localpart(item.userId)))
  );
};
