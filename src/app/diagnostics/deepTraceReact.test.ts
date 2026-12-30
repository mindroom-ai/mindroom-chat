// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { compileFunction, runInThisContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearDeepTrace,
  type DeepTraceSnapshot,
  getDeepTraceHealthSnapshot,
  initializeDeepTraceRecorder,
  readDeepTraceMemorySnapshot,
  readDeepTraceSnapshot,
  setDeepTraceEnabled,
} from './deepTrace';

const hook = '__MINDROOM_REACT_UPDATE_DEPTH__';
const observe = () => (globalThis as Record<string, unknown>)[hook] as (depth: number) => void;
const files = ['lazy-app.js', 'react.js'];
const origin = 'capacitor://localhost/assets/';
const desktop = { scriptTable: { build: 123456, files } };
const samples = (snapshot: DeepTraceSnapshot = readDeepTraceMemorySnapshot()) =>
  snapshot.events.filter((event) => event.name === 'react.update_depth').map((event) => event.data);

// Run the installed production client, including its real counter and throw, under a bundle URL.
const require = createRequire(import.meta.url);
const load = <T>(pkg: string, name: string, imports: Record<string, unknown> = {}): T => {
  const path = join(
    dirname(require.resolve(`${pkg}/package.json`)),
    'cjs',
    `${name}.production.js`
  );
  const exports = {};
  compileFunction(readFileSync(path, 'utf8'), ['exports', 'require'], {
    filename: origin + files[1],
  })(exports, (id: string) => imports[id] ?? require(id));
  return exports as T;
};
const react = load<typeof import('react')>('react', 'react');
const dom = load<typeof import('react-dom')>('react-dom', 'react-dom', { react });
const { createRoot } = load<typeof import('react-dom/client')>('react-dom', 'react-dom-client', {
  react,
  'react-dom': dom,
});
const render = (limit: number) => {
  const failed = vi.fn();
  const root = createRoot(document.createElement('div'), { onUncaughtError: failed });
  const Loop = compileFunction(
    `return function PrivateName() {
       const [n, set] = react.useState(0);
       react.useLayoutEffect(() => { if (n < limit) set(n + 1); });
       return null;
     }`,
    ['react', 'limit'],
    { filename: origin + files[0] }
  )(react, limit) as () => null;
  dom.flushSync(() => root.render(react.createElement(Loop)));
  root.unmount();
  return failed;
};

const formatter = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
const limit = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')!;
let dispose: () => void;
beforeEach(() => {
  vi.stubGlobal('mindroomDesktop', desktop);
  Object.defineProperty(Error, 'prepareStackTrace', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  localStorage.clear();
  dispose = initializeDeepTraceRecorder();
});
afterEach(() => {
  if (formatter) Object.defineProperty(Error, 'prepareStackTrace', formatter);
  else Reflect.deleteProperty(Error, 'prepareStackTrace');
  Object.defineProperty(Error, 'stackTraceLimit', limit);
  dispose();
  vi.unstubAllGlobals();
});

it('observes only integer depths and preserves the production guard and reset on observer failure', () => {
  const broken = vi.fn(() => {
    throw new Error('synthetic');
  });
  vi.stubGlobal(hook, broken);
  expect(render(10)).not.toHaveBeenCalled();
  expect(broken).not.toHaveBeenCalled();
  expect(render(60)).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining('#185') }),
    expect.anything()
  );
  expect(broken.mock.calls).toEqual([[0], [48], [49], [50], [51]]);
  expect(render(1)).not.toHaveBeenCalled();
});

it('flushes the final scheduling calls, including the lazy caller, only when React throws', async () => {
  expect(observe()).toBeUndefined();
  await setDeepTraceEnabled(true);
  await clearDeepTrace();
  expect(render(51)).not.toHaveBeenCalled();
  expect(samples()).toEqual([]);
  expect(render(60)).toHaveBeenCalledOnce();
  expect(getDeepTraceHealthSnapshot().flushing).toBe(true);
  const events = samples();
  expect(events.map((data) => data?.depth)).toEqual([48, 49, 50, 51]);
  for (const data of events) {
    expect(data).toMatchObject({ build: 123456, script_0: 1 });
    expect(
      Object.entries(data!).some(([key, value]) => key.startsWith('script_') && value === 0)
    ).toBe(true);
    expect(Object.values(data!).every(Number.isSafeInteger)).toBe(true);
  }
  expect(samples(await readDeepTraceSnapshot())).toEqual(events);
});

type Call = (callback: () => void) => void;
const caller = (filename: string): Call =>
  runInThisContext('(next => next())', { filename }) as Call;
const schedule = (depth: number) => caller(origin + files[0])(() => observe()(depth));

it('bounds duplicate samples, drops abandoned chains, and forgets pending samples on clear and stop', async () => {
  await setDeepTraceEnabled(true);
  schedule(48);
  schedule(49);
  observe()(0);
  schedule(50);
  schedule(50);
  schedule(51);
  expect(samples().map((data) => data?.depth)).toEqual([50, 51]);
  schedule(48);
  await clearDeepTrace();
  schedule(51);
  expect(samples().map((data) => data?.depth)).toEqual([51]);

  await clearDeepTrace();
  schedule(49);
  const stale = observe();
  await setDeepTraceEnabled(false);
  expect(observe()).toBeUndefined();
  await setDeepTraceEnabled(true);
  caller(origin + files[0])(() => stale(51));
  schedule(51);
  expect(samples().map((data) => data?.depth)).toEqual([51]);
  dispose();
  expect(observe()).toBeUndefined();
});

it('uses exact script filenames, not sourceURL, and restores the formatter and limit in memory-only mode', async () => {
  vi.stubGlobal('indexedDB', undefined);
  await setDeepTraceEnabled(true);
  Reflect.deleteProperty(Error, 'prepareStackTrace');
  Error.stackTraceLimit = 1;
  const real = caller(origin + files[0]);
  const query = caller(`${origin}${files[0]}?secret`);
  const foreign = caller('https://example.org/assets/react.js');
  const spoof = runInThisContext(
    `eval('(next => next())\\n//# sourceURL=${origin}${files[0]}')`
  ) as Call;
  real(() => query(() => foreign(() => spoof(() => observe()(51)))));
  expect(Object.hasOwn(Error, 'prepareStackTrace')).toBe(false);
  expect(Error.stackTraceLimit).toBe(1);
  expect(samples()).toEqual([{ depth: 51, build: 123456, script_0: 0, line_0: 1, column_0: 10 }]);
});

it('does not touch existing formatters or accessor descriptors', async () => {
  await setDeepTraceEnabled(true);
  const custom = vi.fn();
  for (const descriptor of [{ value: custom }, { get: custom }]) {
    Object.defineProperty(Error, 'prepareStackTrace', { configurable: true, ...descriptor });
    const before = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
    schedule(51);
    expect(Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')).toEqual(before);
  }
  expect(custom).not.toHaveBeenCalled();
  expect(samples()).toEqual([]);
});

it('does not arm the hook outside desktop builds', async () => {
  vi.stubGlobal('mindroomDesktop', undefined);
  await setDeepTraceEnabled(true);
  expect(observe()).toBeUndefined();
});

it('keeps the twelfth frame and no more even for deep shared code', async () => {
  await setDeepTraceEnabled(true);
  const shared = runInThisContext(
    '(function nest(n, next) { if (n) nest(n - 1, next); else next(); })',
    { filename: origin + files[1] }
  ) as (n: number, next: () => void) => void;
  shared(15, () => observe()(51));
  const [sample] = samples();
  expect(sample).toHaveProperty('column_11');
  expect(Object.keys(sample!)).toHaveLength(38);
});

it('does not capture with an inherited formatter or a non-restorable own property', async () => {
  await setDeepTraceEnabled(true);
  const capture = vi.fn(Error.captureStackTrace);
  for (const own of [false, true]) {
    class Probe extends Error {}
    Object.defineProperty(Probe, 'stackTraceLimit', limit);
    if (own) Object.defineProperty(Probe, 'prepareStackTrace', { value: undefined });
    Probe.captureStackTrace = capture;
    vi.stubGlobal('Error', Probe);
    schedule(51);
    vi.unstubAllGlobals();
  }
  expect(capture).not.toHaveBeenCalled();
  expect(samples()).toEqual([]);
});

it('restores the exact descriptors and preserves #185 if probing fails', async () => {
  await setDeepTraceEnabled(true);
  const before = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
  const broken = vi.spyOn(Error, 'captureStackTrace').mockImplementation((probe) => {
    Object.defineProperty(probe, 'stack', {
      get: () => {
        throw new Error('synthetic');
      },
    });
  });
  try {
    expect(render(60)).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('#185') }),
      expect.anything()
    );
    expect(broken).toHaveBeenCalledTimes(4);
    expect(samples()).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')).toEqual(before);
    expect(Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')).toEqual(limit);
  } finally {
    broken.mockRestore();
  }
});
