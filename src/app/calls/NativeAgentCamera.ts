import { App as NativeApp } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import { recordDeepTraceEvent } from '../diagnostics/deepTrace';
import { agentShareBinding, isShareDocumentHidden } from './agentShareBinding';
import type { CallMember } from './callMemberships';
import {
  CopilotShare,
  type CopilotShareOptions,
  type CopilotStatus,
  type ShareEndCause,
} from './CopilotShare';

type CameraOptions = Omit<CopilotShareOptions, 'media'> & { media?: CopilotShareOptions['media'] };

/** Retains the selected lens for this call, not the capture or its publication. */
export class NativeAgentCamera {
  readonly iosPublisherIdentity = undefined;
  private closed = false;
  private active?: boolean;
  private listener?: PluginListenerHandle;
  private paused = false;
  private attempt?: CopilotShare;
  private draining?: Promise<void>;
  private timer?: number;
  private backoff = 0;
  private stamp?: string;
  private readonly peer: CallMember;

  constructor(
    private readonly options: () => CameraOptions,
    { stamp, peer }: { stamp: string; peer: CallMember },
    private selection: MediaTrackConstraints,
    private readonly showPending: (status: 'camera-paused' | 'publishing') => void,
    private readonly ended: (reason?: CopilotStatus, drain?: Promise<void>) => void
  ) {
    this.stamp = stamp;
    this.peer = peer;
  }

  async start() {
    if (this.closed) return;
    window.addEventListener('pagehide', this.pageHidden);
    try {
      const listener = await NativeApp.addListener('appStateChange', ({ isActive }) => {
        this.active = isActive;
        this.check();
      });
      if (this.closed) return await listener.remove();
      this.listener = listener;
      if (this.active === undefined) {
        const { isActive } = await NativeApp.getState();
        this.active ??= isActive; // A newer bridge event wins.
      }
      if (!this.attempt && !this.draining && this.binding()) {
        this.cancelRetry();
        await this.acquire();
      }
    } catch {
      this.stop('unavailable');
    }
  }

  check = () => {
    if (this.attempt) this.attempt.check();
    else if (this.binding() && !this.draining && this.timer === undefined)
      this.timer = window.setTimeout(() => {
        this.timer = undefined;
        if (this.binding()) void this.acquire();
      }, this.backoff);
  };

  private binding = () => {
    if (this.closed) return;
    let pair: ReturnType<typeof agentShareBinding>;
    try {
      pair = agentShareBinding({
        ...this.options(),
        retainedCamera: { peer: this.peer, stamp: this.stamp },
      });
    } catch {
      /* A torn-down Matrix session is not an audience. */
    }
    if (!pair) {
      this.stop('unavailable');
      return;
    }
    if (this.active === undefined) return;
    if (pair === 'waiting' || !this.active || isShareDocumentHidden()) {
      this.pause();
      return;
    }
    this.stamp ??= pair.stamp;
    return pair;
  };

  pauseForRejoin() {
    // Only RoomCall's automatic recovery can replace the caller's membership.
    this.stamp = undefined;
    this.pause();
  }

  visibilityChanged() {
    this.check();
  }

  private acquire() {
    const { media, ...options } = this.options();
    if (!media) return Promise.resolve();
    const attempt = new CopilotShare({
      ...options,
      media,
      nativeCamera: {
        binding: this.binding,
        denied: () => this.stop('camera-unavailable', 'permission'),
      },
      started: (binding) => {
        this.backoff = 0;
        if (this.paused) recordDeepTraceEvent('calls.agent_camera.recovered');
        this.paused = false;
        options.started(binding);
      },
      ended: (reason, cause) => {
        if (this.attempt !== attempt) return;
        if (cause === 'muted' || cause === 'ended' || cause === 'busy') {
          this.backoff = Math.min(2 * (this.backoff || 250), 15_000);
          this.pause();
        } else this.stop(reason, cause);
      },
    });
    this.attempt = attempt;
    return attempt.start(this.selection);
  }

  flipCamera(facing: 'user' | 'environment') {
    if (!this.attempt) return;
    this.selection = { facingMode: { exact: facing } };
    this.retire();
    if (!this.closed && !this.paused) this.showPending('publishing');
  }

  private cancelRetry() {
    window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private retire() {
    this.cancelRetry();
    const attempt = this.attempt;
    if (!attempt) return;
    this.attempt = undefined;
    // Reserve the local drain before unpublishing can synchronously notify RoomCall.
    this.draining = Promise.resolve()
      .then(() => attempt.releaseCamera())
      .then(() => {
        this.draining = undefined;
        this.check();
      });
    attempt.stop();
  }

  private pause() {
    const changed = !this.paused || !!this.attempt;
    if (!this.paused) recordDeepTraceEvent('calls.agent_camera.interrupted');
    this.paused = true;
    this.retire();
    if (changed && !this.closed) this.showPending('camera-paused');
  }

  private pageHidden = () => this.stop(undefined, 'hidden');

  stop(reason?: CopilotStatus, cause?: ShareEndCause) {
    if (this.closed) return;
    this.closed = true;
    this.retire();
    window.removeEventListener('pagehide', this.pageHidden);
    void this.listener?.remove().catch(() => undefined);
    recordDeepTraceEvent(
      `calls.agent_camera.stopped.${cause ?? (reason ? 'binding_or_publication' : 'stop')}`
    );
    this.ended(reason, this.draining);
  }
}
