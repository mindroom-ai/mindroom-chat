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

export const matchAgentMember = (agentName: string) => {
  const base = `mindroom_${agentName.toLowerCase()}`;
  const namespaced = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_${NAMESPACE}$`);
  return ({ userId }: AgentMember) => {
    const localpart = (getMxIdLocalPart(userId) ?? '').toLowerCase();
    if (localpart === base) return 'exact';
    if (namespaced.test(localpart)) return 'namespaced';
    return undefined;
  };
};

export const agentMember = (
  room: { getJoinedMembers: () => AgentMember[] } | null | undefined,
  agentName: string
): AgentMember | undefined => {
  const members = room?.getJoinedMembers() ?? [];
  const match = matchAgentMember(agentName);
  return (
    members.find((item) => match(item) === 'exact') ??
    members.find((item) => match(item) === 'namespaced')
  );
};
