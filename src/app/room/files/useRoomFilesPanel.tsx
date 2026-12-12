import { useCallback, useState, type ComponentProps } from 'react';
import { Button, Text } from 'folds';
import { lazyPart, type PartLoadRetry } from '../../lib/lazyPart';
import { PartUnavailable } from '../../ui/PartUnavailable';
import type { RoomFilesPanel } from './RoomFilesPanel';
import { filesText as s } from './strings';

export function useRoomFilesPanel(roomId: string) {
  const [openRoom, setOpenRoom] = useState<string>();
  const show = useCallback(() => setOpenRoom(roomId), [roomId, setOpenRoom]);
  const close = useCallback(
    () => setOpenRoom((current) => (current === roomId ? undefined : current)),
    [roomId, setOpenRoom]
  );
  return { open: openRoom === roomId, show, close };
}

function FilesUnavailable({
  onClose,
  retryLoad,
}: ComponentProps<typeof RoomFilesPanel> & PartLoadRetry) {
  return (
    <PartUnavailable retryLoad={retryLoad}>
      <Button type="button" onClick={onClose}>
        <Text>{s.close}</Text>
      </Button>
    </PartUnavailable>
  );
}

export const RoomFilesPanelPart = lazyPart(
  () => import('./RoomFilesPanel').then(({ RoomFilesPanel: Panel }) => ({ default: Panel })),
  FilesUnavailable
);
