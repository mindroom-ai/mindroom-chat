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
    /** The confirmed revision shown, or undefined when it has no provable Matrix event ID. */
    effectiveEventId: string | undefined;
    /** A proof for this encrypted revision and the signed-in account, when available. */
    revisionProof?: string;
  };
  conversation: MessageConversation;
  /** Replaceable native prose, if it can be separated from controls. Render it to keep it. */
  children: ReactNode;
};
