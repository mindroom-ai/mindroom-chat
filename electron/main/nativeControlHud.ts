import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { isRecord } from './desktopBridgeStatus';
import type { HudViewState } from './desktopControlHudView';

const BINARY = 'mindroom-control-hud';
const QUIT_GRACE_MS = 500;

type HudPaths = { isPackaged: boolean; resourcesPath: string; unpackagedDir: string };

export const resolveControlHudPath = ({
  isPackaged,
  resourcesPath,
  unpackagedDir,
  isTest,
  testOverride,
}: HudPaths & { isTest?: boolean; testOverride?: string }): string | undefined => {
  if (isPackaged) return path.join(resourcesPath, BINARY);
  if (testOverride) return path.resolve(testOverride);
  return isTest ? undefined : path.join(unpackagedDir, BINARY);
};

export const resolveControlHudIconPath = ({
  isPackaged,
  resourcesPath,
  unpackagedDir,
}: HudPaths): string =>
  isPackaged ? path.join(resourcesPath, 'icon.icns') : path.join(unpackagedDir, 'icon.png');

export type NativeHudEvent = 'stop' | 'toggle-collapse' | 'drag-start' | 'drag-end';
export type StartNativeHud = (callbacks: {
  onEvent: (event: NativeHudEvent) => void;
  onWindows?: (ids: number[]) => void;
  onFailure: (error: unknown) => void;
}) => {
  show(state: HudViewState): void;
  hide(): void;
  dispose(): void;
  closed: Promise<void>;
  pid(): number | undefined;
};

export const windowIds = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.length <= 32 &&
  new Set(value).size === value.length &&
  value.every(
    (id: unknown) => typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 0xffffffff
  );

export const startNativeControlHud = (
  binaryPath: string,
  iconPath: string | undefined,
  { onEvent, onFailure, onWindows }: Parameters<StartNativeHud>[0]
): ReturnType<StartNativeHud> => {
  const transport = startHudProcess(
    binaryPath,
    onFailure,
    ({ type, windowIds: ids }) => {
      if (type === 'hud_windows' && windowIds(ids) && ids.length === 1) onWindows?.(ids);
      if (
        type === 'stop' ||
        type === 'toggle-collapse' ||
        type === 'drag-start' ||
        type === 'drag-end'
      )
        onEvent(type);
    },
    iconPath
  );
  let lastLine = '';
  const send = (command: { type: 'hide' } | ({ type: 'show' } & HudViewState)) => {
    const line = JSON.stringify(command);
    if (lastLine !== line) transport.send(line);
    lastLine = line;
  };
  return {
    show: (state) => send({ type: 'show', ...state }),
    hide: () => send({ type: 'hide' }),
    dispose: transport.dispose,
    closed: transport.closed,
    pid: transport.pid,
  };
};

// Only Electron main and the bundled native HUDs participate in this pipe.
export const startHudProcess = (
  binaryPath: string,
  onFailure: (error: unknown) => void,
  onMessage: (message: Record<string, unknown>) => void,
  iconPath?: string
) => {
  if (!existsSync(binaryPath)) throw new Error(`Missing native HUD at ${binaryPath}`);
  const args = ['--parent-pid', String(process.pid)];
  if (iconPath) args.push('--icon', iconPath);
  const child = spawn(binaryPath, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  let disposed = false;
  let ended = false;
  let partial = Buffer.alloc(0);
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(drainTimer);
    child.stdout.off('data', read);
    if (ended) return;
    child.stdin.end('{"type":"quit"}\n');
    killTimer = setTimeout(() => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), QUIT_GRACE_MS).unref();
    }, QUIT_GRACE_MS).unref();
  };
  const fail = (error: unknown) => {
    if (disposed) return;
    dispose();
    onFailure(error);
  };
  const read = (chunk: Buffer) => {
    let bytes = Buffer.concat([partial, chunk]);
    while (!disposed) {
      const end = bytes.indexOf(10);
      if ((end < 0 ? bytes.length : end) > 32768) return fail(new Error('Oversized HUD frame'));
      if (end < 0) {
        partial = Buffer.from(bytes);
        break;
      }
      const line = bytes.toString('utf8', 0, end);
      bytes = bytes.subarray(end + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (isRecord(message)) onMessage(message);
    }
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    ended = true;
    clearTimeout(killTimer);
    fail(new Error(`Native HUD exited (${signal ?? code})`));
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.stdout.on('data', read);
  child.stdout.on('end', () => fail(new Error('Native HUD output closed')));
  child.once('exit', onExit);
  child.once('close', () => {
    ended = true;
    clearTimeout(killTimer);
    child.off('exit', onExit);
    child.off('error', fail);
    child.stdin.off('error', fail);
    // An in-flight write can still report EPIPE after the child has closed.
    child.stdin.on('error', () => {});
    child.stdout.off('data', read);
  });

  return {
    closed: new Promise<void>((resolve) => {
      child.once('close', () => resolve());
      child.once('exit', () => resolve());
    }),
    send(line: string) {
      if (disposed) return;
      if (child.stdin.writableLength > 65536) return fail(new Error('Native HUD blocked'));
      if (!child.stdin.write(`${line}\n`) && !drainTimer) {
        drainTimer = setTimeout(() => fail(new Error('Native HUD blocked')), 1000).unref();
        child.stdin.once('drain', () => {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        });
      }
    },
    dispose,
    pid: () => (!disposed && !ended ? child.pid : undefined),
  };
};
