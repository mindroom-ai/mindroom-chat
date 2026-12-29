import { untilAborted } from './mindroomRequestError';

export const readBounded = async (
  stream: ReadableStream<Uint8Array> | null,
  cap: number,
  signal: AbortSignal,
  overflow: () => Error = () => new RangeError('Body exceeds the byte limit.')
) => {
  const reader = stream?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (reader) {
      signal.throwIfAborted();
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > cap) {
        throw overflow();
      }
      chunks.push(value);
    }
  } finally {
    void reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};
