import { spawn, type ChildProcessByStdio } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type {
  DesktopAccessAvailability,
  DesktopAccessDeviceStatus,
} from '../../src/app/lib/desktopBridge';
import { isDesktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import { asNullableString, asString, isRecord, normalizeHelperStatus } from './desktopBridgeStatus';

export { normalizeHelperStatus };

const HELPER_APP_NAME = 'MindRoom Desktop Helper.app';
const HELPER_EXEC_REL = path.join('Contents', 'MacOS', 'MindRoom Desktop Helper');
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const KILL_GRACE_MS = 1_500;

export type DesktopHelperResolution =
  | { availability: 'available'; binaryPath: string }
  | { availability: Exclude<DesktopAccessAvailability, 'available'> };

export type ResolveDesktopHelperOptions = {
  platform: NodeJS.Platform;
  arch: string;
  isPackaged: boolean;
  resourcesPath: string;
  unpackagedRoot: string;
  envOverride?: string;
  existsSync?: (filePath: string) => boolean;
};

export const resolveDesktopHelperBinary = (
  options: ResolveDesktopHelperOptions
): DesktopHelperResolution => {
  const exists = options.existsSync ?? fs.existsSync;
  if (!options.isPackaged && options.envOverride?.trim()) {
    const resolved = path.resolve(options.envOverride.trim());
    return exists(resolved)
      ? { availability: 'available', binaryPath: resolved }
      : { availability: 'helper_missing' };
  }
  if (options.platform !== 'darwin') return { availability: 'unsupported_platform' };
  if (options.arch !== 'arm64') return { availability: 'unsupported_arch' };

  const candidate = options.isPackaged
    ? path.resolve(options.resourcesPath, '..', 'Helpers', HELPER_APP_NAME, HELPER_EXEC_REL)
    : path.resolve(options.unpackagedRoot, 'build', 'electron', HELPER_APP_NAME, HELPER_EXEC_REL);
  return exists(candidate)
    ? { availability: 'available', binaryPath: candidate }
    : { availability: 'helper_missing' };
};

export class DesktopHelperError extends Error {
  readonly code: string;
  readonly recovery: string | null;
  readonly retryable: boolean;

  constructor(code: string, message: string, recovery?: string | null, retryable = false) {
    super(message);
    this.name = 'DesktopHelperError';
    this.code = code;
    this.recovery = recovery ?? null;
    this.retryable = retryable;
  }
}

export type DesktopHelperRetirement = {
  untilExit: Promise<void>;
  terminate: () => void;
};

export type DesktopBridgeExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  unexpected: boolean;
  wasReady: boolean;
};

export type DesktopHudFrame =
  | { type: 'overlay'; v: 2; account_key: string; command: Record<string, unknown> }
  | { type: 'foreground_yield'; v?: 2; account_key: string; yielding: boolean };

export type DesktopBridgeProcessOptions = {
  onOverlayReady?: () => void;
  onHudFrame?: (frame: DesktopHudFrame) => void;
  binaryPath: string;
  configPath?: string;
  storagePath?: string;
  testHomeDir?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  stopTimeoutMs?: number;
  onStatus?: (status: DesktopAccessDeviceStatus) => void;
  onTransportLoss?: (retirement: DesktopHelperRetirement) => void;
  onExit?: (info: DesktopBridgeExit) => void;
  onLiveDesktop?: (event: Record<string, unknown>) => void;
};

type PendingRequest = {
  action: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class DesktopBridgeProcess {
  private readonly onHudFrame?: DesktopBridgeProcessOptions['onHudFrame'];
  private readonly onOverlayReady?: () => void;
  private readonly binaryPath: string;
  private readonly configPath: string;
  private readonly storagePath: string;
  private readonly testHomeDir?: string;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly onStatus?: DesktopBridgeProcessOptions['onStatus'];
  private readonly onTransportLoss?: DesktopBridgeProcessOptions['onTransportLoss'];
  private transportLost = false;
  private readonly onExit?: DesktopBridgeProcessOptions['onExit'];

  private readonly onLiveDesktop?: DesktopBridgeProcessOptions['onLiveDesktop'];
  private liveDesktop = false;

  private child: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
  private startPromise: Promise<void> | undefined;
  private retirement: DesktopHelperRetirement | undefined;
  private protocolVersion: 1 | 2 | null = null;
  private cachedStatus: DesktopAccessDeviceStatus | null = null;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(options: DesktopBridgeProcessOptions) {
    this.onOverlayReady = options.onOverlayReady;
    this.onHudFrame = options.onHudFrame;
    this.binaryPath = options.binaryPath;
    this.configPath = options.configPath ?? path.join(os.homedir(), '.mindroom', 'config.yaml');
    this.storagePath = options.storagePath ?? path.join(os.homedir(), '.mindroom', 'mindroom_data');
    this.testHomeDir = options.testHomeDir;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.onStatus = options.onStatus;
    this.onTransportLoss = options.onTransportLoss;
    this.onExit = options.onExit;
    this.onLiveDesktop = options.onLiveDesktop;
  }

  isRunning(): boolean {
    return this.protocolVersion !== null;
  }

  supportsLiveDesktop(): boolean {
    return this.protocolVersion === 2 && this.liveDesktop;
  }

  hasPendingStart(): boolean {
    return [...this.pending.values()].some(({ action }) => action === 'start');
  }

  supportsBrowserExtensionInstall(): boolean {
    // The RPCs arrived with protocol v2. A v1 helper may reject unknown actions without a request ID.
    return this.protocolVersion === 2;
  }

  lastStatus(): DesktopAccessDeviceStatus | null {
    return this.cachedStatus;
  }

  start(): Promise<void> {
    if (this.isRunning()) return Promise.resolve();
    if (this.startPromise) return this.startPromise;

    if (this.retirement) {
      return Promise.reject(
        new DesktopHelperError('helper_stopped', 'Desktop helper is stopping.')
      );
    }

    this.startPromise = new Promise<void>((resolve, reject) => {
      const child = spawn(
        this.binaryPath,
        ['--config', this.configPath, '--storage-path', this.storagePath],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: this.testHomeDir
            ? {
                ...process.env,
                HOME: this.testHomeDir,
                // Override inherited settings and the helper's shared short-path fallback.
                MINDROOM_BROWSER_RELAY_SOCKET: path.join(this.testHomeDir, 'run', 's'),
              }
            : undefined,
        }
      );
      this.child = child;
      // Readline forwards errors while open but detaches on close. Keep raw listeners
      // for late errors, and fence a trailing unterminated line before readline sees EOF.
      const disconnected = () => this.loseTransport(child);
      child.stdin.on('error', disconnected).once('close', disconnected);
      child.stdout.on('error', disconnected).once('end', disconnected).once('close', disconnected);
      child.stderr.on('error', disconnected);
      child.stderr.resume();

      let overlay = false;
      let startupError: DesktopHelperError | undefined;
      const failStartup = (error: DesktopHelperError): void => {
        clearTimeout(startupTimer);
        startupError = error;
        // Keep startup pending until the helper no longer owns its storage.
        void this.stop();
      };
      const startupTimer = setTimeout(() => {
        if (!this.retirement) {
          failStartup(
            new DesktopHelperError('startup_timeout', 'Desktop helper did not say hello.')
          );
        }
      }, this.startupTimeoutMs);

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('error', disconnected);
      const cleanup = (): void => {
        clearTimeout(startupTimer);
        rl.close();
        this.child = undefined;
        this.transportLost = false;
        this.startPromise = undefined;
        this.retirement = undefined;
        this.protocolVersion = null;
        this.cachedStatus = null;
      };
      rl.on('line', (line) => {
        if (this.child !== child || this.retirement) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        let frame: unknown;
        try {
          frame = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!isRecord(frame)) return;
        if (!this.isRunning()) {
          if (frame.type !== 'hello') return;
          const version = frame.protocol_version;
          if (version === 1 || version === 2) {
            clearTimeout(startupTimer);
            this.protocolVersion = version;
            const capabilities =
              version === 2 && Array.isArray(frame.capabilities) ? frame.capabilities : [];
            overlay = capabilities.includes('overlay_v1');
            this.liveDesktop = overlay && capabilities.includes('live_desktop_v1');
            if (overlay) this.onOverlayReady?.();
            this.startPromise = undefined;
            resolve();
          } else {
            const reported = typeof version === 'number' ? String(version) : 'missing or invalid';
            failStartup(
              new DesktopHelperError(
                'unsupported_protocol_version',
                `Unsupported Desktop Helper protocol version (${reported}); expected 1 or 2.`
              )
            );
          }
          return;
        }
        if (frame.type === 'overlay' || frame.type === 'foreground_yield') {
          if (
            this.protocolVersion !== 2 ||
            'request_id' in frame ||
            !isDesktopAccountKey(frame.account_key)
          )
            return;
          if (overlay && frame.type === 'overlay' && frame.v === 2 && isRecord(frame.command)) {
            this.onHudFrame?.({
              type: 'overlay',
              v: 2,
              account_key: frame.account_key,
              command: frame.command,
            });
          }
          if (
            frame.type === 'foreground_yield' &&
            (frame.v === 2 || frame.v === undefined) &&
            typeof frame.yielding === 'boolean'
          ) {
            this.onHudFrame?.({
              type: 'foreground_yield',
              account_key: frame.account_key,
              yielding: frame.yielding,
            });
          }
          return;
        }
        if (frame.type === 'live_desktop_packet' || frame.type === 'live_desktop_closed') {
          if (this.supportsLiveDesktop() && frame.v === 2 && !('request_id' in frame)) {
            this.onLiveDesktop?.(frame);
          }
          return;
        }
        if (frame.type === 'status') {
          this.applyStatus(frame.status);
          return;
        }
        if (frame.type === 'response' || typeof frame.request_id === 'string') {
          this.handleResponse(frame);
        }
      });

      child.on('error', (error) => {
        // A failed spawn has no PID and will not emit exit.
        if (this.child !== child) return;
        if (child.pid !== undefined) return disconnected();
        cleanup();
        reject(
          new DesktopHelperError('spawn_failed', error.message || 'Failed to spawn desktop helper.')
        );
      });

      child.once('exit', (code, signal) => {
        if (this.child !== child) return;
        const unexpected = this.transportLost || !this.retirement;
        const wasReady = this.isRunning() || (this.transportLost && !this.startPromise);
        const message = !unexpected
          ? 'Desktop helper stopped.'
          : this.startPromise
            ? `Desktop helper exited before ready (code=${String(code)}, signal=${String(signal)}).`
            : 'Desktop helper exited unexpectedly.';
        cleanup();
        const exitError = new DesktopHelperError(
          unexpected ? 'helper_exited' : 'helper_stopped',
          message
        );
        reject(startupError ?? exitError);
        this.rejectAllPending(exitError);
        this.onExit?.({ code, signal, unexpected, wasReady });
      });
    });

    return this.startPromise;
  }

  request<T = Record<string, unknown>>(
    action: string,
    parameters: Record<string, unknown> = {},
    timeoutMs = this.requestTimeoutMs
  ): Promise<T> {
    const child = this.child;
    if (!child || !this.isRunning()) {
      return Promise.reject(
        new DesktopHelperError('helper_not_running', 'Desktop helper is not running.')
      );
    }
    const requestId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new DesktopHelperError('timeout', `Desktop helper timed out on ${action}.`));
      }, timeoutMs);
      this.pending.set(requestId, {
        action,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      const v = action === 'set_excluded_windows' || action === 'overlay_event' ? 2 : 1;
      const payload = `${JSON.stringify({ v, request_id: requestId, action, parameters })}\n`;
      try {
        child.stdin.write(payload, 'utf8', (error) => {
          if (error) this.loseTransport(child);
        });
      } catch {
        this.loseTransport(child);
      }
    });
  }

  private loseTransport(child: NonNullable<typeof this.child>): void {
    if (this.child !== child || this.retirement) return;
    this.transportLost = true;
    this.cachedStatus = null;
    this.rejectAllPending(new DesktopHelperError('helper_exited', 'Desktop helper disconnected.'));
    void this.stop();
  }

  stop(): Promise<void> {
    if (this.retirement) return this.retirement.untilExit;
    const child = this.child;
    if (!child) return Promise.resolve();
    this.protocolVersion = null;
    this.rejectAllPending(new DesktopHelperError('helper_stopped', 'Desktop helper stopped.'));

    // SIGTERM can interrupt mouse-up and clipboard restoration. Even an already
    // pending Stop must leave one cleanup interval after initiating EOF.
    const cleanupUntil = performance.now() + Math.min(KILL_GRACE_MS, this.stopTimeoutMs);
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const sendTerm = () => {
      if (this.child !== child || killTimer) return;
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      child.kill('SIGTERM');
    };
    let termTimer = setTimeout(sendTerm, this.stopTimeoutMs);
    let accelerated = false;
    const terminate = () => {
      if (this.child !== child || killTimer || accelerated) return;
      accelerated = true;
      clearTimeout(termTimer);
      const remaining = Math.ceil(cleanupUntil - performance.now());
      if (remaining > 0) termTimer = setTimeout(sendTerm, remaining);
      else sendTerm();
    };
    const untilExit = new Promise<void>((resolve) => {
      child.once(child.pid === undefined ? 'close' : 'exit', () => {
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      });
    });
    this.retirement = { untilExit, terminate };
    try {
      child.stdin.end();
    } catch {
      // A broken pipe may already be closed. Keep the same bounded escalation.
    }
    if (this.child === child && this.transportLost) this.onTransportLoss?.(this.retirement);
    return untilExit;
  }

  private applyStatus(raw: unknown): DesktopAccessDeviceStatus | null {
    const normalized = normalizeHelperStatus(raw);
    if (!normalized) return null;
    this.cachedStatus = normalized;
    this.onStatus?.(normalized);
    return normalized;
  }

  private handleResponse(frame: Record<string, unknown>): void {
    const requestId = typeof frame.request_id === 'string' ? frame.request_id : undefined;
    if (!requestId) return;
    const entry = this.pending.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);

    if (frame.ok === true) {
      const result = isRecord(frame.result) ? frame.result : {};
      // Installation is device-scoped. Do not let its reply overwrite account state after a revoke;
      // the helper publishes changed status independently.
      if (
        entry.action !== 'install_browser_extension' &&
        ('status' in result || entry.action === 'status')
      ) {
        const status = this.applyStatus(result.status);
        if (status) entry.resolve({ ...result, status });
        else
          entry.reject(
            new DesktopHelperError(
              'INCOMPATIBLE_HELPER',
              'Update MindRoom Desktop Helper to use Computer Access for Matrix accounts.'
            )
          );
        return;
      }
      entry.resolve(result);
      return;
    }

    const err = isRecord(frame.error) ? frame.error : {};
    entry.reject(
      new DesktopHelperError(
        asString(err.code, 'helper_error'),
        asString(err.message, 'Desktop helper request failed.'),
        asNullableString(err.recovery),
        Boolean(err.retryable)
      )
    );
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}
