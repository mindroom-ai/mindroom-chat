import { useEffect, useReducer } from 'react';
import { RelationsEvent, type Relations } from 'matrix-js-sdk/lib/models/relations';

/** Follows reactions added, removed, or redacted on a message. */
export const useRelationsUpdates = (relations: Relations | undefined): void => {
  const [, forceUpdate] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!relations) return undefined;
    relations.on(RelationsEvent.Add, forceUpdate);
    relations.on(RelationsEvent.Remove, forceUpdate);
    relations.on(RelationsEvent.Redaction, forceUpdate);
    return () => {
      relations.removeListener(RelationsEvent.Add, forceUpdate);
      relations.removeListener(RelationsEvent.Remove, forceUpdate);
      relations.removeListener(RelationsEvent.Redaction, forceUpdate);
    };
  }, [relations]);
};
