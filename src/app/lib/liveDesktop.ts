import type { DesktopResult } from './desktopBridge';

// Physical decision (10s), authenticated offer and READY (14s), transport allowance (1s).
export const LIVE_OPEN_TIMEOUT_MS = 25000;

export type LiveShare = {
  shareId: string;
  trackSid: string;
  agentUserId: string;
  agentDeviceId: string;
};
export type LiveOpen = LiveShare & {
  kind: 'open';
  accountKey: string;
  roomId: string;
  userId: string;
  deviceId: string;
};
export type LiveRequest =
  | LiveOpen
  | { kind: 'packet'; shareId: string; packet: string }
  | { kind: 'stop' | 'ack' | 'eligible'; shareId: string };
export type LiveEvent = { shareId: string; packet?: string };
export type LiveDesktopBridge = {
  request(request: LiveRequest): Promise<DesktopResult<void>>;
  listen(listener: (event: LiveEvent) => void): () => void;
};

// Only an opaque, bounded base64 envelope. Never decode or interpret a desktop command in Chat.
export const isLivePacket = (packet: unknown): packet is string =>
  typeof packet === 'string' &&
  packet.length > 0 &&
  packet.length <= 12000 &&
  packet.length % 4 === 0 &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(packet);
