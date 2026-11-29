import type { RoomTrigger } from './roomTriggersApi';

export type ThreadTriggerState = {
  activeTriggerCount: number;
  activeTriggerDescriptions: readonly string[];
};

export const isActiveThreadTrigger = (trigger: RoomTrigger, roomId: string, now: number) =>
  trigger.relation === 'target' &&
  trigger.threadMode === 'thread' &&
  Boolean(trigger.targetThreadId) &&
  (!trigger.targetRoomId || trigger.targetRoomId === roomId) &&
  trigger.enabled === true &&
  !trigger.disabledReason &&
  !trigger.pausedReason &&
  (trigger.expiresAt === null || trigger.expiresAt > now);

export const indexThreadTriggers = (
  triggers: readonly RoomTrigger[],
  roomId: string,
  now: number
) => {
  const byThread = new Map<string, string[]>();
  for (const trigger of triggers) {
    const { targetThreadId, description } = trigger;
    if (!targetThreadId || !isActiveThreadTrigger(trigger, roomId, now)) continue;
    const descriptions = byThread.get(targetThreadId);
    if (descriptions) descriptions.push(description);
    else byThread.set(targetThreadId, [description]);
  }
  return new Map<string, ThreadTriggerState>(
    Array.from(byThread, ([id, descriptions]) => [
      id,
      { activeTriggerCount: descriptions.length, activeTriggerDescriptions: descriptions },
    ])
  );
};

export const getActiveThreadTriggers = (
  triggers: readonly RoomTrigger[],
  roomId: string,
  rootId: string,
  now: number
) =>
  triggers.filter(
    (trigger) => trigger.targetThreadId === rootId && isActiveThreadTrigger(trigger, roomId, now)
  );

export const activeThreadTriggerExpiryTimes = (
  triggers: readonly RoomTrigger[],
  roomId: string,
  rootId?: string
) =>
  triggers.flatMap((trigger) =>
    (rootId === undefined || trigger.targetThreadId === rootId) &&
    isActiveThreadTrigger(trigger, roomId, -Infinity)
      ? [trigger.expiresAt ?? undefined]
      : []
  );
