import type { MatrixClient } from 'matrix-js-sdk';
import { tryDesktopAccountKey } from './desktopAccountKey';
import type { DesktopResult } from './desktopBridge';

// Physical decision (10s), authenticated offer and READY (14s), transport allowance (1s).
export const LIVE_OPEN_TIMEOUT_MS = 25000;
export const LIVE_NOT_STARTED = 'LIVE_NOT_STARTED';

export type LiveShare = {
  shareId: string;
  trackSid: string;
  agentUserId: string;
  agentDeviceId: string;
};
export type LiveCall = LiveShare & {
  kind: 'open' | 'eligible';
  accountKey: string;
  roomId: string;
  userId: string;
  deviceId: string;
};
export type LiveRequest =
  | LiveCall
  | { kind: 'packet'; shareId: string; packet: string }
  | { kind: 'stop' | 'ack'; shareId: string };
export type LiveEvent = { shareId: string; packet?: string; closed?: true };
export type LiveDesktopBridge = {
  request(request: LiveRequest): Promise<DesktopResult<void>>;
  listen(listener: (event: LiveEvent) => void): () => void;
};

export function liveCallRequest(
  kind: LiveCall['kind'],
  mx: MatrixClient,
  roomId: string,
  share: LiveShare
): LiveCall | undefined {
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  const accountKey = tryDesktopAccountKey(mx.getHomeserverUrl(), userId);
  return accountKey && userId && deviceId
    ? { ...share, kind, accountKey, roomId, userId, deviceId }
    : undefined;
}

// Only an opaque, bounded base64 envelope. Never decode or interpret a desktop command in Chat.
export const isLivePacket = (packet: unknown): packet is string =>
  typeof packet === 'string' &&
  packet.length > 0 &&
  packet.length <= 12000 &&
  packet.length % 4 === 0 &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(packet);
