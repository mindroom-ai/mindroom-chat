import type { IContent } from 'matrix-js-sdk';
import { type ThreadForkRef, threadForkContent } from '../event-store/threads/threadFork';
import { getMessageRelation } from '../matrix/send/composeMessageRelation';
import type { ThreadModelContent } from '../matrix/protocol/threadModel';

/**
 * A fork draft's start, which every send of the draft shares: one message carries the reference
 * (`root`, its ID once the server has it) and all later ones join its thread.
 */
export type ForkStart = { ref: ThreadForkRef; root?: Promise<string | undefined> };

/**
 * Where a fork draft's message without a relation goes: into the thread of the message that started
 * the fork, once the server confirmed it, or, as the first, it starts the fork, and `settle` hears its
 * server ID; one that was not sent (no ID) gives way to the next.
 */
const placeInFork = async (
  fork: ForkStart
): Promise<{ rootId: string } | { settle: (rootId?: string) => void }> => {
  const started = fork.root;
  if (started) {
    const rootId = await started;
    return rootId ? { rootId } : placeInFork(fork);
  }
  let resolve!: (rootId?: string) => void;
  const root = new Promise<string | undefined>((done) => {
    resolve = done;
  });
  fork.root = root;
  return {
    settle: (rootId) => {
      if (!rootId && fork.root === root) fork.root = undefined;
      resolve(rootId);
    },
  };
};

/**
 * A session's message with the relation it gets. In a fork draft exactly one message carries the
 * reference: the first without a relation, whose `settleFork` hears its server ID. Each later one,
 * a queued text, a caption or an upload sent again, joins that message's thread.
 */
export const placeMessage = async (
  session: { roomId: string; forkStart?: ForkStart; rootModel?: ThreadModelContent },
  content: IContent,
  relation: IContent['m.relates_to'] | undefined
): Promise<{
  content: IContent;
  relation: IContent['m.relates_to'] | undefined;
  settleFork?: (rootId?: string) => void;
}> => {
  const fork = relation ? undefined : session.forkStart;
  if (!fork) {
    if (relation) return { content: { ...content, 'm.relates_to': relation }, relation };
    const pick = !content['m.relates_to'] ? session.rootModel : undefined;
    return { content: pick ? { ...content, ...pick } : content, relation };
  }
  const place = await placeInFork(fork);
  if ('rootId' in place) {
    const joined = getMessageRelation(undefined, undefined, place.rootId);
    return { content: { ...content, 'm.relates_to': joined }, relation: joined };
  }
  return {
    content: { ...content, ...threadForkContent(fork.ref, session.roomId) },
    relation,
    settleFork: place.settle,
  };
};
