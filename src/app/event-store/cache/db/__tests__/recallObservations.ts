import { readExactRecallEvidence } from '../../recallRepository';

export const filterRecallObservations = async (
  sessionId: string,
  roomId: string,
  generation: string | null,
  ids: readonly string[]
) => (await readExactRecallEvidence(sessionId, roomId, ids, generation))?.admitted ?? new Set();
