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
  // The native publisher slot outlives an individual RoomCall during teardown.
  private static readonly pendingReleases = new Set<string>();
  static readonly releaseChanges = new EventTarget();
  static get releasing() {
    return this.pendingReleases.size > 0;
  }

  readonly binding: IosPublisherBinding;
  private listener?: Awaited<ReturnType<typeof nativeAgentScreenShare.addListener>>;
  private timer?: number;

  constructor(
    private readonly shareId: string,
    private readonly parent: string,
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
    this.timer = window.setInterval(() => {
      if (current()) this.renew(() => ended());
    }, 4000);
    try {
      const { trackSid } = await nativeAgentScreenShare.start({
        shareId: this.shareId,
        source,
        identity,
        agentIdentity,
        encrypted,
        parentIdentity: this.parent,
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
    if (this.listener) void nativeAgentScreenShare.heartbeat({ shareId: this.shareId }).catch(lost);
  }

  ready(trackSid: string) {
    return nativeAgentScreenShare.ready({ shareId: this.shareId, trackSid });
  }

  stop() {
    this.binding.backgroundApproved = false;
    window.clearInterval(this.timer);
    const listener = this.listener;
    this.listener = undefined;
    if (!listener) return;
    const { pendingReleases, releaseChanges } = AgentScreenSender;
    pendingReleases.add(this.shareId);
    void nativeAgentScreenShare
      .stop({ shareId: this.shareId })
      .then(() => {
        pendingReleases.delete(this.shareId);
        releaseChanges.dispatchEvent(new Event('change'));
      })
      .catch(() => undefined); // A failed bridge call cannot prove the slot is free.
    void Promise.resolve(listener.remove()).catch(() => undefined);
    releaseChanges.dispatchEvent(new Event('change'));
  }
}
