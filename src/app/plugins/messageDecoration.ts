import type { ReactNode } from 'react';
import type { PluginEvent } from './messageRenderers';

export type MessageConversation = {
  /** The root of this thread, or undefined for room-level conversation. */
  threadId?: string;
  /** The last confirmed message loaded in this conversation, including human messages. */
  latestEventId: string;
  isLatestInConversation: boolean;
};

export type MessageDecorationProps = {
  /** The original row's identity, with the content the timeline is currently rendering. */
  event: PluginEvent & {
    roomId: string;
    eventId: string;
    /** The confirmed revision of the settled answer shown. */
    effectiveEventId: string;
    /** A proof for this encrypted revision and the signed-in account. */
    revisionProof?: string;
  };
  conversation: MessageConversation;
  /** Whether children covers this event's complete native answer, not just trailing prose. */
  canReplaceWholeAnswer: boolean;
  /** Replaceable native prose, if it can be separated from controls. Render it to keep it. */
  children: ReactNode;
};
