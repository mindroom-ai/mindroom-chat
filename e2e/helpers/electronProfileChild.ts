import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { ElectronApplication } from '@playwright/test';

// The real launcher owns the child. Attach to its renderer and main process on loopback.
async function evaluateMain(endpoint: string, expression: string): Promise<unknown> {
  const socket = new WebSocket(endpoint);
  try {
    return await new Promise((resolve, reject) => {
      const timeout = AbortSignal.timeout(5_000);
      timeout.addEventListener('abort', () => reject(timeout.reason), { once: true });
      socket.addEventListener(
        'error',
        () => reject(new Error('Could not attach to profile main process')),
        { once: true }
      );
      socket.addEventListener(
        'open',
        () => {
          socket.send(
            JSON.stringify({
              id: 1,
              method: 'Runtime.evaluate',
              params: { expression, includeCommandLineAPI: true, returnByValue: true },
            })
          );
        },
        { once: true }
      );
      socket.addEventListener('message', ({ data }: MessageEvent<string>) => {
        const reply = JSON.parse(data) as {
          id?: number;
          error?: { message: string };
          result?: {
            exceptionDetails?: { text: string };
            result: { value: unknown; description?: string };
          };
        };
        if (reply.id !== 1) return;
        if (reply.error || reply.result?.exceptionDetails) {
          reject(
            new Error(
              reply.error?.message ??
                reply.result?.result.description ??
                'Profile debugger evaluation failed'
            )
          );
        } else {
          resolve(reply.result?.result.value);
        }
      });
    });
  } finally {
    socket.close();
  }
}

export async function inspectLaunchedApp(app: ElectronApplication) {
  await app.evaluate(() => {
    process.env.MINDROOM_DESKTOP_LAUNCH_PROFILES = '1';
    const cp = process.getBuiltinModule('node:child_process');
    const spawn = cp.spawn.bind(cp);
    const state = globalThis as {
      testProfileChild?: ChildProcess;
      testProfileDebugger?: string;
      testProfileInspector?: string;
    };
    Object.defineProperty(cp, 'spawn', {
      value: (command: string, args: string[] | SpawnOptions, options?: SpawnOptions) => {
        if (!Array.isArray(args)) return spawn(command, args);
        if (!args.some((arg) => arg.startsWith('--profile=')))
          return spawn(command, args, options ?? {});
        if (process.env.MINDROOM_E2E_NO_SANDBOX === '1') args = ['--no-sandbox', ...args];
        if (state.testProfileChild) return spawn(command, args, options ?? {});
        const child = spawn(
          command,
          ['--inspect=127.0.0.1:0', '--remote-debugging-port=0', '--use-mock-keychain', ...args],
          {
            ...options,
            stdio: ['ignore', 'ignore', 'pipe'],
          }
        );
        state.testProfileChild = child;
        let output = '';
        child.stderr.on('data', (bytes: Buffer) => {
          if (state.testProfileDebugger && state.testProfileInspector) return;
          output += bytes.toString();
          state.testProfileDebugger ??= /DevTools listening on (ws:\/\/[^\s]+)\s/.exec(output)?.[1];
          state.testProfileInspector ??= /Debugger listening on (ws:\/\/[^\s]+)\s/.exec(
            output
          )?.[1];
          output = output.slice(-512);
        });
        return child;
      },
    });
  });
  const windowEval = async (expression: string) => {
    const endpoint = await app.evaluate(
      () => (globalThis as { testProfileInspector?: string }).testProfileInspector
    );
    if (!endpoint) throw new Error('Missing profile main-process inspector');
    return evaluateMain(
      endpoint,
      `(() => {
      const win = require('electron').BrowserWindow.getAllWindows()[0];
      return ${expression};
    })()`
    );
  };
  return {
    backgroundWindow: () =>
      windowEval(process.platform === 'darwin' ? 'win.minimize()' : 'win.hide()'),
    windowState: () =>
      windowEval(
        '({ visible: win.isVisible(), minimized: win.isMinimized(), focused: win.isFocused() })'
      ),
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
