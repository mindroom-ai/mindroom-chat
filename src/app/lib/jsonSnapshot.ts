const readOwnData = (value: object, key: PropertyKey): unknown => {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && ('value' in descriptor ? descriptor.value : '[Unreadable]');
  } catch {
    return '[Unreadable]';
  }
};

const isDropped = (v: unknown): boolean =>
  v === undefined || typeof v === 'function' || typeof v === 'symbol';

const snapshot = (value: unknown, ancestors: Set<object>): unknown => {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[Circular]';

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const entry = readOwnData(value, i);
        items.push(isDropped(entry) ? null : snapshot(entry, ancestors));
      }
      return items;
    }
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value)) {
      const entry = readOwnData(value, key);
      if (!isDropped(entry)) out[key] = snapshot(entry, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
};

/** Produces a cycle-free JSON snapshot without invoking accessors or treating any key as special. */
export const sanitizeJsonValue = (value: unknown): unknown => snapshot(value, new Set());

export const stringifyJsonSnapshot = (sanitized: unknown): string => {
  try {
    return JSON.stringify(sanitized, null, 2) ?? 'null';
  } catch {
    return JSON.stringify(String(sanitized));
  }
};

export const safeStringifyJson = (value: unknown): string =>
  stringifyJsonSnapshot(sanitizeJsonValue(value));
