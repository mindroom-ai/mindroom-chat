import { ReminderApiError, type ReminderErrorKind } from './api';

const errors: Record<ReminderErrorKind, string> = {
  unsupported: 'Reminders are not supported on this server.',
  not_found: 'This message or reminder is no longer available.',
  forbidden: 'You do not have permission to do that.',
  quota: 'You have reached the reminder limit. Cancel a pending reminder and try again.',
  conflict: 'This reminder is already being delivered or is no longer pending.',
  invalid: 'Check the reminder time and note, then try again.',
  unavailable: 'Reminders are temporarily unavailable. Try again later.',
  network: 'Could not reach the reminders service. Check your connection and try again.',
  outcome_unknown: 'Could not confirm the change. Check Activity → Reminders before trying again.',
  cancelled: 'The request was cancelled.',
};

export const reminderErrorText = (error: unknown) =>
  errors[error instanceof ReminderApiError ? error.kind : 'unavailable'];

export const reminderStrings = {
  create: 'Remind me',
  edit: 'Edit reminder',
  close: 'Close',
  save: 'Save reminder',
  saving: 'Saving…',
  created: 'Reminder set.',
  updated: 'Reminder updated.',
  time: 'Reminder time',
  timeInvalid: 'Enter a valid date and time.',
  tooSoon: 'Choose a time at least 30 seconds from now.',
  note: 'Note (optional)',
  presetsLabel: 'Reminder presets',
  presets: {
    inTwentyMinutes: 'In 20 min',
    inOneHour: 'In 1 hour',
    inThreeHours: 'In 3 hours',
    tomorrow: 'Tomorrow 9:00 AM',
    nextMonday: 'Next Monday 9:00 AM',
  },
} as const;
