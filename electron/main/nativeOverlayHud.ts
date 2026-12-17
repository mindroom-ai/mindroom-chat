import { startHudProcess, windowIds } from './nativeControlHud';

type Frame = Record<string, unknown>;
type Request = (action: string, parameters: Frame, timeout: number) => Promise<unknown>;
type Timer = ReturnType<typeof setTimeout>;
type Drawing = { account: string; timer?: Timer; sent: boolean };
type Confirmation = {
  account: string;
  requestId: string;
  deadline: number;
  sent: boolean;
  closing?: 'cancel' | 'timeout';
  timer?: Timer;
};

// Capture is independent of the desktop helper and can survive a helper restart.
// A late exit from an old process must not clear its successor's Stop window.
const captureWindows = new Map<object, readonly number[]>();
const listeners = new Set<() => void>();
const overlayPids = new Set<number>();
export const getOverlayPids = () => [...overlayPids];
export const setCaptureHudWindows = (owner: object, ids: readonly number[]): void => {
  if (!windowIds(ids)) return;
  if (ids.length) captureWindows.set(owner, [...ids]);
  else captureWindows.delete(owner);
  for (const notify of listeners) notify();
};

/** One negotiated helper generation. No renderer IPC, and no replay after reconnect. */
export class NativeOverlayHud {
  private hud?: ReturnType<typeof startHudProcess>;
  private startup?: Timer;
  private retiring?: Promise<void>;
  private startsLeft = 0;
  private available = false;
  private windows: number[] = [];
  private grants = new Set<string>();
  private readonly drawings = new Map<string, Drawing>();
  private confirmation?: Confirmation;
  private disposed = false;
  private hadStops = false;
  private published?: Promise<void>;
  private queued?: Frame;

  constructor(
    private readonly request: Request,
    private readonly binaryPath?: string,
    private control: number[] = [],
    private readonly readinessChanged?: () => void
  ) {
    listeners.add(this.publish);
    this.publish();
  }

  liveReady(account: string) {
    return !!this.hud && this.available && this.grants.has(account);
  }

  private setAvailable(available: boolean) {
    if (this.available === available) return;
    this.available = available;
    if (!this.disposed) this.readinessChanged?.();
  }

  setControlWindows(ids: number[]) {
    if (!windowIds(ids)) return;
    this.control = ids;
    this.publish();
  }

  private readonly publish = () => {
    if (this.disposed) return;
    const stops = [...new Set([...this.control, ...Array.from(captureWindows.values()).flat()])];
    const ids = [...new Set([...stops, ...this.windows])];
    if (ids.length > 32 && this.windows.length) return this.disconnect();
    if (this.windows.length && (stops.length || this.hadStops)) {
      this.hadStops = stops.length > 0;
      this.hud?.send(JSON.stringify({ type: 'stop_windows', windowIds: stops }));
    }
    // Swift's overlayWindowIds puts close and confirmation last, after click-through canvases.
    const interactive = new Set([...stops, ...this.windows.slice(-2)]);
    const window_ids = ids.slice(0, 32);
    this.queued = {
      window_ids,
      interactive_window_ids: window_ids.filter((id) => interactive.has(id)),
      overlay_available: this.windows.length !== 0,
    };
    this.published ??= this.drain();
  };

  // Serialize writes and coalesce updates. A late RPC can never reinstall an
  // old owner's window list after a newer one. Do not block the read loop.
  private async drain() {
    while (this.queued && !this.disposed) {
      const update = this.queued;
      const hud = this.hud;
      this.queued = undefined;
      try {
        await this.request('set_excluded_windows', update, 2000);
      } catch {
        if (this.hud) this.disconnect();
        continue;
      }
      // The helper cannot open a consent prompt until it accepts this HUD's exclusions.
      if (hud && hud === this.hud && update.overlay_available === true) this.setAvailable(true);
    }
    this.published = undefined;
  }

  private async afterExclusion(run: () => void) {
    const hud = this.hud;
    do {
      await this.published;
    } while (this.published && hud === this.hud);
    if (hud && hud === this.hud && this.windows.length) run();
  }

  update(grants: Set<string>) {
    const first = !this.grants.size;
    this.grants = grants;
    for (const [id, item] of this.drawings) {
      if (!grants.has(item.account)) this.clear(id);
    }
    if (this.confirmation && !grants.has(this.confirmation.account)) this.cancel(this.confirmation);
    if (!grants.size && this.hud && !this.confirmation) this.disconnect();
    if (!first || !grants.size) return;
    // One launch and one replacement per uninterrupted grant session, never per status poll.
    this.startsLeft = this.hud ? 1 : 2;
    this.start();
  }

  private start() {
    if (this.disposed || this.hud || !this.binaryPath || !this.grants.size) return;
    if (this.retiring || !this.startsLeft) return;
    this.startsLeft -= 1;
    try {
      const hud = startHudProcess(
        this.binaryPath,
        () => {
          if (this.hud === hud) this.disconnect();
        },
        (message) => {
          if (this.hud === hud) this.receive(message);
        }
      );
      this.hud = hud;
      // The panel may still be visible after dispose() and before actual exit.
      const pid = hud.pid();
      if (pid !== undefined) {
        overlayPids.add(pid);
        void hud.closed.then(() => overlayPids.delete(pid));
      }
      this.startup = setTimeout(() => this.disconnect(), 3000);
    } catch {
      // Leave availability false. Retry on a new control session, not every status.
    }
  }

  private event(account: string, event: Frame) {
    if (this.disposed) return;
    const hud = this.hud;
    void this.request('overlay_event', { account_key: account, event }, 2000).catch(() => {
      if (hud && hud === this.hud) this.disconnect();
    });
  }

  command(account: string, command: Frame) {
    const { type, id, requestId, timeoutMs } = command;
    const ready =
      this.hud &&
      this.windows.length > 0 &&
      this.grants.has(account) &&
      Buffer.byteLength(JSON.stringify(command)) <= 32768;
    if (type === 'confirm_cancel') {
      const item = this.confirmation;
      if (item && item.account === account && item.requestId === requestId) this.cancel(item);
    } else if (type === 'confirm_show' && typeof requestId === 'string') {
      if (
        !ready ||
        this.confirmation ||
        typeof timeoutMs !== 'number' ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > 60000
      ) {
        if (this.confirmation?.requestId === requestId && this.confirmation.account === account)
          this.cancel(this.confirmation);
        else this.event(account, { type: 'confirm_result', requestId, decision: 'cancel' });
        return;
      }
      const item: Confirmation = {
        account,
        requestId,
        deadline: Date.now() + timeoutMs,
        sent: false,
      };
      this.confirmation = item;
      item.timer = setTimeout(() => this.cancel(item, 'timeout'), timeoutMs);
      void this.afterExclusion(() => {
        if (item !== this.confirmation || item.closing) return;
        const remaining = item.deadline - Date.now();
        if (remaining <= 0) return this.cancel(item, 'timeout');
        item.sent = true;
        this.hud?.send(JSON.stringify({ ...command, timeoutMs: Math.min(timeoutMs, remaining) }));
      });
    } else if (typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
      const previous = this.drawings.get(id);
      if (type === 'clear' && previous?.account === account) this.clear(id);
      if (type !== 'draw') return;
      if (!ready || previous || this.drawings.size >= 32) return this.dismiss(account, id);
      const item: Drawing = { account, sent: false };
      this.drawings.set(id, item);
      item.timer = setTimeout(() => this.disconnect(), 2000);
      void this.afterExclusion(() => {
        if (this.drawings.get(id) !== item) return;
        item.sent = true;
        this.hud?.send(JSON.stringify(command));
      });
    }
  }

  private clear(id: string) {
    clearTimeout(this.drawings.get(id)?.timer);
    this.drawings.delete(id);
    this.hud?.send(JSON.stringify({ type: 'clear', id }));
  }

  private dismiss(account: string, id: string, reason = 'failed') {
    this.event(account, { type: 'annotation_dismissed', id, reason });
  }

  private cancel(item: Confirmation, reason: 'cancel' | 'timeout' = 'cancel') {
    if (item.closing || item !== this.confirmation) return;
    item.closing = reason;
    clearTimeout(item.timer);
    if (!item.sent) return this.finish(item, reason);
    // Keep the helper's synthetic-input interlock held until Swift orders out
    // the panel, even when the helper itself initiated this cancellation.
    item.timer = setTimeout(() => this.disconnect(), 1000);
    this.hud?.send(JSON.stringify({ type: 'confirm_cancel', requestId: item.requestId }));
  }

  private finish(item: Confirmation, decision: string) {
    this.confirmation = undefined;
    clearTimeout(item.timer);
    this.event(item.account, { type: 'confirm_result', requestId: item.requestId, decision });
    if (!this.grants.size) this.disconnect();
  }

  private receive({ type, id, reason, requestId, decision, windowIds: ids }: Frame) {
    if (type === 'overlay_windows') {
      if (!windowIds(ids) || ids.length < 3) return this.disconnect();
      clearTimeout(this.startup);
      // Swift invalidates the old topology. Also fence any unsent work here.
      for (const [group, drawing] of this.drawings) {
        this.clear(group);
        this.dismiss(drawing.account, group);
      }
      if (this.confirmation) this.cancel(this.confirmation);
      this.windows = ids;
      this.publish();
    } else if (type === 'confirm_result') {
      const item = this.confirmation;
      if (
        !item?.sent ||
        item.requestId !== requestId ||
        (decision !== 'approve' && decision !== 'cancel' && decision !== 'timeout')
      )
        return;
      this.finish(item, item.closing ?? (Date.now() >= item.deadline ? 'timeout' : decision));
    } else if (typeof id === 'string') {
      const item = this.drawings.get(id);
      if (!item?.sent) return;
      if (type === 'annotation_shown' && item.timer) {
        clearTimeout(item.timer);
        item.timer = undefined;
        void this.afterExclusion(() => {
          if (this.drawings.get(id) === item) this.event(item.account, { type, id });
        });
      } else if (
        type === 'annotation_dismissed' &&
        (reason === 'user' || reason === 'expired' || reason === 'failed')
      ) {
        clearTimeout(item.timer);
        this.drawings.delete(id);
        this.dismiss(item.account, id, reason);
      }
    }
  }

  private disconnect() {
    const hud = this.hud;
    if (!hud) return;
    // Fence both directions now, not after the grace period for quit. The host
    // treats false availability as proof that no clickable panel remains.
    this.hud = undefined;
    clearTimeout(this.startup);
    const item = this.confirmation;
    if (item) {
      clearTimeout(item.timer);
      item.closing ??= 'cancel';
      if (item.sent)
        hud.send(JSON.stringify({ type: 'confirm_cancel', requestId: item.requestId }));
    }
    hud.send('{"type":"clear"}');
    hud.dispose();
    for (const [id, drawing] of this.drawings) {
      clearTimeout(drawing.timer);
      this.dismiss(drawing.account, id);
    }
    this.drawings.clear();
    // Keep the old IDs in every union and the request reserved until actual
    // process death, including on EPIPE, EOF, SIGTERM and forced shutdown.
    this.retiring = hud.closed.then(async () => {
      this.windows = [];
      if (item) this.finish(item, item.closing ?? 'cancel');
      this.publish();
      await this.published;
      this.retiring = undefined;
      this.start();
    });
    this.setAvailable(false);
  }

  waitForExit() {
    return this.retiring;
  }

  dispose() {
    this.disposed = true;
    listeners.delete(this.publish);
    this.disconnect();
  }
}
