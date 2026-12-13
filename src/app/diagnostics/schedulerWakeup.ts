/**
 * Dispatched on the global object by `patches/scheduler+0.28.0.patch` when React
 * Scheduler retires a MessageChannel after a work wakeup times out and switches
 * to timers. `detail.elapsedMs` is how long that wakeup had been outstanding.
 * Failed health probes do not emit this event.
 */
export const SCHEDULER_WAKEUP_REPLACED_EVENT = 'mindroom:scheduler-wakeup-replaced';
