import { desktopBridge } from '../lib/nativeShell';

export const REACT_DEPTH_EVENT = 'react.update_depth';
const HOOK = '__MINDROOM_REACT_UPDATE_DEPTH__';
type Sample = Record<string, number>;

const position = (value: number | null): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

// Let V8 format only our own fresh probe. Never inspect React's error or a stack string.
const callSites = (observer: (depth: number) => void): NodeJS.CallSite[] => {
  const formatter = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
  const limit = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
  if (
    typeof Error.captureStackTrace !== 'function' ||
    !limit?.writable ||
    (formatter
      ? !formatter.configurable || !('value' in formatter) || formatter.value !== undefined
      : 'prepareStackTrace' in Error || !Object.isExtensible(Error))
  ) {
    return [];
  }

  const probe: { stack?: unknown } = {};
  let result: NodeJS.CallSite[] = [];
  try {
    Error.stackTraceLimit = 24;
    Error.captureStackTrace(probe, observer);
    Object.defineProperty(Error, 'prepareStackTrace', {
      configurable: true,
      value: (error: unknown, frames: NodeJS.CallSite[]) => {
        if (error === probe) result = frames;
      },
    });
    void probe.stack;
  } finally {
    if (formatter) Object.defineProperty(Error, 'prepareStackTrace', formatter);
    else Reflect.deleteProperty(Error, 'prepareStackTrace');
    Object.defineProperty(Error, 'stackTraceLimit', limit);
  }
  return result;
};

/** The production react-dom patch signals 0 on crossing into the final depths and 51 before #185. */
export const startReactDepthCapture = (record: (data: Sample, flush: boolean) => void) => {
  const table = desktopBridge()?.scriptTable;
  if (!table || HOOK in globalThis) return;
  const scripts = table.files.map((name) => `capacitor://localhost/assets/${name}`);
  let pending: Sample[] = [];
  let active = true;
  let last = 0;
  const clear = () => {
    pending = [];
    last = 0;
  };
  const observe = (depth: number) => {
    if (!active) return;
    if (depth === 0) return clear();
    if (!Number.isInteger(depth) || depth < 48 || depth > 51 || depth <= last) return;
    last = depth;
    const data: Sample = { depth, build: table.build };
    let index = 0;
    try {
      for (const frame of callSites(observe)) {
        if (frame.isEval() || frame.isNative() || frame.isAsync()) continue;
        const file = frame.getFileName();
        const script = file ? scripts.indexOf(file) : -1;
        if (script < 0) continue;
        const line = frame.getLineNumber();
        const column = frame.getColumnNumber();
        if (!position(line) || !position(column)) continue;
        data[`script_${index}`] = script;
        data[`line_${index}`] = line;
        data[`column_${index}`] = column;
        if (++index === 12) break;
      }
      if (index) pending.push(data);
    } finally {
      if (depth === 51) {
        const chain = pending;
        clear();
        chain.forEach((sample, i) => record(sample, i === chain.length - 1));
      }
    }
  };
  if (!Reflect.defineProperty(globalThis, HOOK, { configurable: true, value: observe })) return;
  return {
    clear,
    stop: () => {
      active = false;
      clear();
      if (Object.getOwnPropertyDescriptor(globalThis, HOOK)?.value === observe) {
        Reflect.deleteProperty(globalThis, HOOK);
      }
    },
  };
};
