import { getMxIdServer } from '../matrix/matrix';
import { isTrustedMindroomAgent, type RoomTrustContext } from '../matrix/protocol/agentTrustStore';

export const trustsMessageSender = (
  trust: unknown,
  sender: string,
  viewerId: string,
  room?: RoomTrustContext
): boolean => {
  if (trust !== 'server') return isTrustedMindroomAgent(sender, viewerId, room);
  const server = getMxIdServer(sender);
  return !!server && server === getMxIdServer(viewerId);
};
