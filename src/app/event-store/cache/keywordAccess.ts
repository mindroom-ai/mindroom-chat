// Worker-safe access to the optional keyword part of the event cache.
export {
  beginKeywordRoom,
  commitKeywordPage,
  getKeywordRoom,
  keywordDirtyPage,
  keywordGateCurrent,
  keywordRead,
  keywordStores,
  KEYWORD_BY_KEY,
  KEYWORD_BY_TIME,
  purgeKeywordRoom,
  readKeywordOwnedSources,
  readKeywordSources,
  type KeywordDoc,
  type KeywordEntry,
  type KeywordRoom,
  type KeywordShard,
  type KeywordSource,
  type KeywordSourceWrite,
  type KeywordText,
} from './db/cacheStoreKeywords';
export {
  CACHE_STORE_DB_VERSION,
  KEYWORD_DIRTY,
  KEYWORD_DOCS,
  KEYWORD_LINKS,
  KEYWORD_POS,
  KEYWORD_POST,
  KEYWORD_SHARDS,
  KEYWORD_STATE,
  getCacheStoreByteBudget,
} from './db/cacheStoreSchema';
export { isConfirmedPlaintextRoom } from './db/cacheStoreEncryption';
export { requestResult, transactionComplete } from './db/cacheStorePages';
export { recallRawBaseEvidence, recallRawEvidence } from './db/cacheStoreRecallEvidence';
export {
  bitAdd,
  bitHas,
  bitSlots,
  keywordCjk,
  KEYWORD_SHARD_SIZE,
  KEYWORD_TITLE,
  type KeywordPositions,
  positionPairs,
  positionSlot,
  postingSlots,
  reverseKeyword,
  type KeywordPosting,
} from './db/keywordCodec';
