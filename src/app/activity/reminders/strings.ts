export const remindersListStrings = {
  tab: 'Reminders',
  tabWithCount: (count: string) => `Reminders, ${count} pending`,
  statuses: {
    pending: 'Pending',
    delivered: 'Delivered',
    cancelled: 'Cancelled',
    failed: 'Failed',
  },
  filter: 'Reminder status',
  overdue: 'Overdue',
  edit: 'Edit',
  cancel: 'Cancel reminder',
  cancelling: 'Cancelling…',
  empty: {
    pending: 'No pending reminders.',
    delivered: 'No delivered reminders.',
    cancelled: 'No cancelled reminders.',
    failed: 'No failed reminders.',
  },
  loading: 'Loading reminders…',
  more: 'Show more reminders',
  retry: 'Try again',
} as const;
