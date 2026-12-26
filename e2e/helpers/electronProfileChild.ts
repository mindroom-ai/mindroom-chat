import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { ElectronApplication } from '@playwright/test';

// The real launcher owns the child. Give it an ephemeral debugger so Playwright can drive it.
export async function inspectLaunchedApp(app: ElectronApplication) {
  await app.evaluate(() => {
    process.env.MINDROOM_DESKTOP_LAUNCH_PROFILES = '1';
    const cp = process.getBuiltinModule('node:child_process');
    const spawn = cp.spawn.bind(cp);
    const state = globalThis as { testProfileChild?: ChildProcess; testProfileDebugger?: string };
    Object.defineProperty(cp, 'spawn', {
      value: (command: string, args: string[] | SpawnOptions, options?: SpawnOptions) => {
        if (!Array.isArray(args)) return spawn(command, args);
        if (!args.some((arg) => arg.startsWith('--profile=')))
          return spawn(command, args, options ?? {});
        if (process.env.MINDROOM_E2E_NO_SANDBOX === '1') args = ['--no-sandbox', ...args];
        if (state.testProfileChild) return spawn(command, args, options ?? {});
        const child = spawn(command, ['--remote-debugging-port=0', ...args], {
          ...options,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        state.testProfileChild = child;
        child.stderr.on('data', (bytes: Buffer) => {
          state.testProfileDebugger ??= /DevTools listening on (ws:\/\/[^\s]+)/.exec(
            bytes.toString()
          )?.[1];
        });
        return child;
      },
    });
  });
  return {
    endpoint: () =>
      app.evaluate(() => (globalThis as { testProfileDebugger?: string }).testProfileDebugger),
    stop: () =>
      app.evaluate(async () => {
        const child = (globalThis as { testProfileChild?: ChildProcess }).testProfileChild;
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        await new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
          if (!child.kill('SIGKILL')) resolve();
        });
      }),
  };
}
