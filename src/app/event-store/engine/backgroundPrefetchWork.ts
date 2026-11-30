import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { BACKGROUND_IMAGE_MAX_BYTES } from '../../matrix/protocol/eventAttachments';
import type { PrefetchEventAttachmentsOptions } from '../cache/attachmentRepository';
import {
  createPreferLiveEventMapper,
  decryptWithoutCacheWriteThrough,
} from '../cache/eventRepository';
import type { BackfillScheduler } from './backfillScheduler';

type SaveMedia = (events: MatrixEvent[], options: PrefetchEventAttachmentsOptions) => Promise<void>;

export const createBackgroundPrefetchWork = ({
  mx,
  scheduler,
  readEvents,
  attachmentWriter,
}: {
  mx: MatrixClient;
  scheduler: BackfillScheduler;
  readEvents: (roomId: string, ids: string[]) => Promise<Map<string, Partial<IEvent>>>;
  attachmentWriter: (roomId: string) => SaveMedia;
}) => ({
  loadImageEvents: async (room: Room, ids: string[]) => {
    const cached = await readEvents(room.roomId, ids);
    const map = createPreferLiveEventMapper(
      room,
      mx.getEventMapper({ decrypt: false, preventReEmit: true })
    );
    return Promise.all(
      [...cached.values()].map(async (raw) => {
        const event = map(raw);
        await decryptWithoutCacheWriteThrough(mx, event);
        const replacement = event.replacingEvent();
        if (replacement) await decryptWithoutCacheWriteThrough(mx, replacement);
        return event;
      })
    );
  },
  saveAttachments: (
    room: Room,
    events: MatrixEvent[],
    tier: 'essential' | 'images',
    admit: () => Promise<boolean>
  ) => {
    if (!events.length) return Promise.resolve(true);
    const prefetch = attachmentWriter(room.roomId);
    return scheduler.enqueue({
      roomId: room.roomId,
      kind: 'room-attachments',
      priority: 4,
      execute: async (signal) => {
        let admitted = await admit();
        if (!admitted || signal.aborted) return false;
        await prefetch(events, {
          tiers: [tier],
          maxImageBytes: BACKGROUND_IMAGE_MAX_BYTES,
          skipEvictionCheck: true,
          signal,
          canDownload: async () => {
            admitted = admitted && (await admit());
            return admitted;
          },
        });
        return admitted;
      },
    });
  },
});
