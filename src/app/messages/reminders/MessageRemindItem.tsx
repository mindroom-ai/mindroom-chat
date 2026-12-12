import { useContext } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { Icons } from 'folds';
import type { MindroomTransport } from '../../computer/mindroomTransport';
import { MenuEntry } from '../../ui/MenuEntry';
import { reminderStrings } from './strings';
import { useRemindersAvailability } from './useReminders';
import { useRemindersTransport } from './useRemindersTransport';

function AvailableRemindItem({ onOpen }: { onOpen: (route: MindroomTransport) => void }) {
  const route = useRemindersTransport();
  const availability = useRemindersAvailability(route);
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

export function MessageRemindItem(props: { onOpen: (route: MindroomTransport) => void }) {
  return useContext(QueryClientContext) ? <AvailableRemindItem {...props} /> : null;
}
