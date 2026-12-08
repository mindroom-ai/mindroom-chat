import type { MatrixClient } from 'matrix-js-sdk';

let canvasPageCache = new WeakMap<MatrixClient, Map<string, string>>();

export const getCanvasPageCache = () => canvasPageCache;

export const clearCanvasPageCache = (): void => {
  canvasPageCache = new WeakMap();
};
