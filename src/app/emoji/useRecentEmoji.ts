import { useEffect, useMemo, useState } from 'react';
import { ClientEvent, MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { AccountDataEvent } from '../matrix/types/accountData';
import { matchesEnum } from '../lib/matchesEnum';
import type { ImagePack } from './custom/ImagePack';
import type { IEmoji } from './emoji';
import { useEmojiData } from './emojiData';
import { type RecentEmoji, type UnnamedEmoji, resolveRecentEmoji } from './recent-emoji-list';

export type { RecentEmoji } from './recent-emoji-list';

/**
 * Follows both account-data histories, ranked by frecency. Custom emoji must be in `imagePacks`.
 * Unicode emoji show as text until the emoji data loads, then get names without changing keys.
 */
export const useRecentEmoji = (
  client: MatrixClient,
  limit?: number,
  imagePacks?: ImagePack[]
): RecentEmoji[] => {
  const [version, setVersion] = useState(0);
  const emojiData = useEmojiData();

  useEffect(() => {
    // The list is read from the account data, so a new version is all a reader needs.
    const bumpOnRecentEmoji = (event: MatrixEvent) => {
      const type = event.getType();
      if (
        !matchesEnum(type, AccountDataEvent.RecentEmoji) &&
        !matchesEnum(type, AccountDataEvent.ElementRecentEmoji)
      )
        return;
      setVersion((count) => count + 1);
    };
    client.on(ClientEvent.AccountData, bumpOnRecentEmoji);
    return () => {
      client.off(ClientEvent.AccountData, bumpOnRecentEmoji);
    };
  }, [client]);

  return useMemo(() => {
    void version;
    const lookUp = (unicode: string): IEmoji | UnnamedEmoji | undefined => {
      if (!emojiData) return { unicode };
      const named = emojiData.getEmojiByUnicode(unicode);
      return named && (named.unicode === unicode ? named : { ...named, unicode });
    };
    return resolveRecentEmoji(client, lookUp, imagePacks, limit);
  }, [client, limit, imagePacks, version, emojiData]);
};
