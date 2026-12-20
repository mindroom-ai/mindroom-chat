import type { MatrixClient } from 'matrix-js-sdk';
import type { IosPublisherBinding } from './agentShareBinding';
import { deriveIosScreenKey, validMediaKeyIndex } from './callKeyProvider';
import {
  nativeAgentScreenShare,
  type IosScreenSource,
  type NativeScreenShareSheetStrings,
} from './nativeScreenShare';
import { requestSfuGrant } from './rtcFocus';

export type AgentScreenOptions = {
  source: IosScreenSource;
  serviceUrl: string;
  strings?: NativeScreenShareSheetStrings;
  parentKey?: { key: Uint8Array; index: number };
};

/** The bridge owns no Matrix membership or consent. CopilotShare owns both audience and Ready. */
export class AgentScreenSender {
  readonly binding: IosPublisherBinding;
  private listener?: Awaited<ReturnType<typeof nativeAgentScreenShare.addListener>>;
  private timer?: number;
  private started = false;

  constructor(
    private readonly shareId: string,
    parent: string,
    encrypted: boolean
  ) {
    this.binding = {
      identity: `${parent}-ios-${shareId}`,
      trackName: `mindroom.screen.v1:${shareId}`,
      encrypted,
      backgroundApproved: false,
    };
  }

  async start(
    mx: MatrixClient,
    roomId: string,
    deviceId: string,
    agentIdentity: string,
    { source, serviceUrl, parentKey, strings }: AgentScreenOptions,
    current: () => boolean,
    ended: (cancelled?: boolean) => void
  ) {
    const { identity, encrypted } = this.binding;
    if (encrypted && !validMediaKeyIndex(parentKey?.index)) return ended();
    const token = await mx.getOpenIdToken();
    if (!current()) return undefined;
    const grant = await requestSfuGrant(serviceUrl, {
      roomId,
      deviceId: `${deviceId}-ios-${this.shareId}`,
      token,
    });
    if (!current()) return undefined;
    const keyBase64 = parentKey && (await deriveIosScreenKey(parentKey.key, this.shareId));
    if (!current()) return undefined;
    const listener = await nativeAgentScreenShare.addListener((event) => {
      if (event.shareId !== this.shareId) return;
      if (event.state === 'stopped') ended(event.reason === 'cancelled');
      if (event.state === 'approved' && source === 'ios_screen')
        this.binding.backgroundApproved = true;
    });
    if (!current()) {
      await listener.remove();
      return undefined;
    }
    this.listener = listener;
    const scope = { shareId: this.shareId };
    this.started = true;
    this.timer = window.setInterval(() => {
      if (current()) this.renew(() => ended());
    }, 4000);
    try {
      const { trackSid } = await nativeAgentScreenShare.start({
        ...scope,
        source,
        identity,
        agentIdentity,
        encrypted,
        parentIdentity: `${mx.getSafeUserId()}:${deviceId}`,
        url: grant.url,
        token: grant.jwt,
        strings,
        ...(encrypted && { keyBase64, keyIndex: 0 }),
      });
      if (!current()) return undefined;
      if (this.binding.trackSid && this.binding.trackSid !== trackSid) return ended();
      return trackSid;
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'PICKER_CANCELLED'
      )
        return ended(true);
      throw error;
    }
  }

  renew(lost: () => void) {
    if (this.started) void nativeAgentScreenShare.heartbeat({ shareId: this.shareId }).catch(lost);
  }

  ready(trackSid: string) {
    return nativeAgentScreenShare.ready({ shareId: this.shareId, trackSid });
  }

  stop() {
    this.binding.backgroundApproved = false;
    if (this.started)
      void nativeAgentScreenShare.stop({ shareId: this.shareId }).catch(() => undefined);
    window.clearInterval(this.timer);
    void Promise.resolve(this.listener?.remove()).catch(() => undefined);
  }
}
