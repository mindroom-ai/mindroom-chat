import { useContext } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { Icons } from 'folds';
import type { MindroomTransport } from '../../computer/mindroomTransport';
import { useRoomMindroomServer } from '../../computer/useRoomMindroomServer';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { MenuEntry } from '../../ui/MenuEntry';
import { reminderStrings } from './strings';
import { useRemindersAvailability } from './useReminders';
import { useRemindersTransport } from './useRemindersTransport';

type RemindItemProps = { roomId: string; onOpen: (route: MindroomTransport) => void };

function AvailableRemindItem({ roomId, onOpen }: RemindItemProps) {
  const mx = useMatrixClient();
  const { hasAgent } = useRoomMindroomServer(mx, roomId);
  const route = useRemindersTransport(hasAgent);
  const availability = useRemindersAvailability(hasAgent ? route : undefined);
  if (!route || availability !== 'available') return null;
  return (
    <MenuEntry
      label={reminderStrings.create}
      icon={Icons.Clock}
      aria-haspopup="dialog"
      onSelect={() => onOpen(route)}
    />
  );
}

export function MessageRemindItem(props: RemindItemProps) {
  return useContext(QueryClientContext) ? <AvailableRemindItem {...props} /> : null;
}
