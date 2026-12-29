import { MatrixError, Method, type MatrixClient } from 'matrix-js-sdk';
import { AccountDataEvent } from '../../matrix/types/accountData';
import type { PackContent } from './types';

export const readFreshPersonalPack = async (
  client: MatrixClient
): Promise<PackContent | undefined> => {
  try {
    // The SDK's getAccountDataFromServer can return cached sync data.
    return await client.http.authedRequest<PackContent>(
      Method.Get,
      `/user/${encodeURIComponent(client.getSafeUserId())}/account_data/${AccountDataEvent.PoniesUserEmotes}`
    );
  } catch (error) {
    if (error instanceof MatrixError && error.errcode === 'M_NOT_FOUND') return undefined;
    throw error;
  }
};
