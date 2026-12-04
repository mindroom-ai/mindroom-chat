type MarkdownEngine = typeof import('./markdownEngine');

let engine: MarkdownEngine | undefined;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

/** One lazy boundary for both the composer and live preview. Failed loads can be retried. */
export const loadMarkdownEngine = (): Promise<void> => {
  loading ??= import('./markdownEngine').then(
    (module) => {
      engine = module;
      listeners.forEach((listener) => listener());
    },
    (error: unknown) => {
      loading = undefined;
      throw error;
    }
  );
  return loading;
};

export const getMarkdownEngine = () => engine;

export const subscribeMarkdownEngine = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
