import { App as NativeApp } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api';
import { abortDeadline } from '../lib/combineAbortSignals';
import { untilAborted } from '../lib/mindroomRequestError';
import { recordDeepTraceEvent } from '../diagnostics/deepTrace';
import {
  isCurrentModelRuntime,
  signedModelDevices,
  type ModelRuntime,
} from '../matrix/runtimeDeviceTrust';
import { agentShareBinding, isShareDocumentHidden } from './agentShareBinding';
import {
  CopilotShare,
  type CopilotShareOptions,
  type CopilotStatus,
  type ShareEndCause,
} from './CopilotShare';

/** A local choice for one confirmed call. Only the disposable CopilotShare can send pixels. */
export class NativeAgentCamera {
  readonly iosPublisherIdentity = undefined;
  private closed = false;
  private active?: boolean;
  private foregroundSync?: 'required' | AbortController;
  private foregroundRetry?: number;
  private paused = false;
  private listener?: PluginListenerHandle;
  private runtime?: ModelRuntime;
  private trustCheck?: Promise<boolean>;
  private attempt?: CopilotShare;
  private work?: Promise<unknown>;
  private draining?: Promise<unknown>;
  private timer?: number;
  private backoff = 0;

  constructor(
    private readonly options: CopilotShareOptions,
    private readonly stamp: string,
    private selection: MediaTrackConstraints,
    private readonly showPending: (status: 'camera-paused' | 'publishing') => void,
    private readonly ended: (reason?: CopilotStatus, drain?: Promise<unknown>) => void
  ) {}

  start() {
    if (this.closed) return Promise.resolve();
    window.addEventListener('pagehide', this.pageHidden);
    return this.run(async () => {
      // Bind the approval now so it can wait for the app and call without accepting a new key.
      const { mx, agent } = this.options;
      const devices = await signedModelDevices(mx, [agent]);
      if (this.closed) return;
      this.runtime = devices.find((runtime) => runtime.deviceId === this.options.pinnedDevice);
      if (!this.runtime) return this.stop('agent');
      mx.on(CryptoEvent.DevicesUpdated, this.devicesChanged);
      mx.on(CryptoEvent.UserTrustStatusChanged, this.trustChanged);

      const listener = await NativeApp.addListener('appStateChange', ({ isActive }) => {
        this.active = isActive;
        this.check();
      });
      if (this.closed) return listener.remove();
      this.listener = listener;
      if (this.active === undefined) {
        const { isActive } = await NativeApp.getState();
        this.active ??= isActive; // A newer event wins over the initial bridge read.
      }
      await this.acquire();
    });
  }

  check = (): boolean => this.attempt?.check() ?? this.current();

  private current(): boolean {
    if (this.closed) return false;
    let pair;
    try {
      pair = agentShareBinding({ ...this.options, cameraStamp: this.stamp });
    } catch {
      /* A torn-down Matrix session is not an audience. */
    }
    if (!pair) {
      this.stop('unavailable');
      return false;
    }
    if (isShareDocumentHidden() || (!this.active && this.foregroundSync)) {
      this.cancelForegroundSync();
      this.foregroundSync = 'required';
    } else if (this.active && this.foregroundSync === 'required') {
      const request = new AbortController();
      this.foregroundSync = request;
      void this.resumeAfterSync(request.signal);
    }
    if (this.active === undefined) return false;
    if (pair === 'waiting' || this.trustCheck || !this.active || this.foregroundSync) {
      this.pause();
      return false;
    }
    if (!this.attempt && !this.work && !this.draining && this.timer === undefined) {
      this.timer = window.setTimeout(() => {
        this.timer = undefined;
        void this.run(() => this.acquire());
      }, this.backoff || 250);
    }
    return true;
  }

  private cancelForegroundSync() {
    window.clearTimeout(this.foregroundRetry);
    if (this.foregroundSync !== 'required') this.foregroundSync?.abort();
  }

  private async resumeAfterSync(signal: AbortSignal) {
    const applied = await this.options.mx.requestFreshSync(signal).catch(() => false);
    if (signal.aborted) return;
    if (!applied) return this.stop('unavailable');
    await this.refreshForegroundDevice(signal);
  }

  private async refreshForegroundDevice(signal: AbortSignal, backoff = 500) {
    if (signal.aborted) return;
    const { runtime } = this;
    const crypto = this.options.mx.getCrypto();
    if (!runtime || !crypto) return this.stop('agent');
    const query = abortDeadline(15_000, signal);
    let key;
    try {
      // Applying /sync invalidates device lists, but the normal SDK key query can still be pending.
      key = await untilAborted(
        crypto.refreshDeviceIdentityKey(runtime.userId, runtime.deviceId, query.signal),
        query.signal
      );
    } catch {
      if (!signal.aborted)
        this.foregroundRetry = window.setTimeout(() => {
          void this.refreshForegroundDevice(signal, Math.min(backoff * 2, 15_000));
        }, backoff);
      return;
    } finally {
      query.stop();
    }
    if (signal.aborted) return;
    if (key !== runtime.curveKey) return this.stop('agent');
    this.foregroundSync = undefined;
    this.refreshTrust();
  }

  visibilityChanged() {
    this.check();
  }

  private async acquire() {
    const { runtime } = this;
    if (this.closed || !runtime) return;
    if (!(await isCurrentModelRuntime(this.options.mx, runtime))) return this.stop('agent');
    if (!this.check()) return;

    const attempt: CopilotShare = new CopilotShare({
      ...this.options,
      nativeCamera: {
        runtime,
        current: () => this.attempt === attempt && this.current(),
        // A permission sheet may have made the app inactive during this very acquisition.
        // Cleanup holds off replacement attempts until the acquisition settles.
        denied: () => this.stop('camera-unavailable', 'permission'),
      },
      started: (binding) => {
        this.backoff = 0;
        if (this.paused) recordDeepTraceEvent('calls.agent_camera.recovered');
        this.paused = false;
        this.options.started(binding);
      },
      ended: (reason, cause) => {
        if (this.attempt !== attempt) return;
        if (cause === 'muted' || cause === 'ended' || cause === 'busy') {
          this.backoff = Math.min(15_000, this.backoff ? 2 * this.backoff : 500);
          this.pause();
        } else this.stop(reason, cause);
      },
    });
    this.attempt = attempt;
    await attempt.start(this.selection);
  }

  flipCamera(facing: 'user' | 'environment') {
    if (!this.attempt) return;
    this.selection = { facingMode: { exact: facing } };
    this.retire();
    if (!this.closed && !this.paused) this.showPending('publishing');
  }

  private run<T>(task: () => Promise<T>) {
    const work = Promise.resolve()
      .then(task)
      .catch(() => this.stop('unavailable'));
    this.work = work;
    void work.then(() => {
      if (this.work === work) this.work = undefined;
      this.check();
    });
    return work;
  }

  private retire() {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    const attempt = this.attempt;
    if (!attempt) return;
    this.attempt = undefined;
    const work = this.work;
    // Reserve the drain before unpublish can synchronously notify RoomCall listeners.
    this.draining = Promise.resolve()
      .then(() => Promise.all([work, attempt.released]))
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
  private devicesChanged = (users: string[]) => {
    if (users.includes(this.options.agent)) this.refreshTrust();
  };
  private trustChanged = (user: string) => {
    if (user === this.options.agent) this.refreshTrust();
  };

  private refreshTrust() {
    if (!this.runtime || this.closed) return;
    const pending = isCurrentModelRuntime(this.options.mx, this.runtime).catch(() => false);
    this.trustCheck = pending;
    this.pause();
    void pending.then((valid) => {
      if (this.trustCheck !== pending || this.closed) return;
      this.trustCheck = undefined;
      if (valid) this.check();
      else this.stop('agent');
    });
  }

  stop(reason?: CopilotStatus, cause?: ShareEndCause) {
    if (this.closed) return;
    this.closed = true;
    this.retire();
    window.removeEventListener('pagehide', this.pageHidden);
    void Promise.resolve(this.listener?.remove()).catch(() => undefined);
    const { mx } = this.options;
    this.cancelForegroundSync();
    mx.off(CryptoEvent.DevicesUpdated, this.devicesChanged);
    mx.off(CryptoEvent.UserTrustStatusChanged, this.trustChanged);
    recordDeepTraceEvent(
      `calls.agent_camera.stopped.${cause ?? (reason ? 'binding_or_publication' : 'stop')}`
    );
    this.ended(reason, this.draining);
  }
}
