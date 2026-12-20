import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { createSessionId, getSessionScopedStorageKey } from '../matrix/session/sessions';
import { isRecord } from '../lib/isRecord';
import type { CustomRecallSettings } from './recallDirect';
import { validDimensions, type RecallPin, type RecallProviderInfo } from './recallProvider';

export type RecallApproval = RecallPin &
  RecallProviderInfo &
  (
    | { kind: 'mindroom'; admissionRoomId?: string }
    | { kind: 'custom'; settings: CustomRecallSettings }
  );
export type RecallSettingsValue =
  | { mode: 'off' }
  | { mode: 'keywords'; review?: true }
  | { mode: 'meaning'; approval: RecallApproval };
const OFF: RecallSettingsValue = { mode: 'off' };
const KEYWORDS: RecallSettingsValue = { mode: 'keywords' };
const NEEDS_REVIEW: RecallSettingsValue = { mode: 'keywords', review: true };
const values = new Map<string, { raw: string | null; value: RecallSettingsValue }>();
const listeners = new Map<string, Set<() => void>>();
export const recallSessionId = (mx: MatrixClient) => {
  const userId = mx.getUserId();
  const baseUrl = mx.getHomeserverUrl();
  return userId && baseUrl ? createSessionId(baseUrl, userId) : undefined;
};
const key = (session: string) => getSessionScopedStorageKey(session, 'history-search-v1');

const parse = (raw: string | null): RecallSettingsValue => {
  try {
    const input: unknown = raw ? JSON.parse(raw) : null;
    if (!isRecord(input)) return OFF;
    if (input.mode === 'keywords') return input.review === true ? NEEDS_REVIEW : KEYWORDS;
    if (input.mode !== 'meaning' || !isRecord(input.approval)) return OFF;
    const {
      kind,
      signature,
      dimensions,
      destination,
      model,
      provider,
      tags,
      settings,
      admissionRoomId,
    } = input.approval;
    if (
      typeof signature !== 'string' ||
      !validDimensions(dimensions) ||
      typeof destination !== 'string' ||
      typeof model !== 'string' ||
      typeof provider !== 'string' ||
      !Array.isArray(tags) ||
      !tags.every((tag): tag is string => typeof tag === 'string')
    )
      return KEYWORDS;
    const info = { signature, dimensions, destination, model, provider, tags };
    if (kind === 'mindroom') {
      if (
        admissionRoomId !== undefined &&
        (typeof admissionRoomId !== 'string' || !admissionRoomId.startsWith('!'))
      )
        return KEYWORDS;
      return { mode: 'meaning', approval: { ...info, kind, admissionRoomId } };
    }
    if (
      kind !== 'custom' ||
      !isRecord(settings) ||
      typeof settings.endpoint !== 'string' ||
      typeof settings.model !== 'string' ||
      typeof settings.queryPrefix !== 'string' ||
      typeof settings.documentPrefix !== 'string' ||
      (settings.dimensions !== undefined && !validDimensions(settings.dimensions))
    )
      return KEYWORDS;
    const { endpoint, queryPrefix, documentPrefix } = settings;
    if (endpoint !== destination || settings.model !== model) return KEYWORDS;
    return {
      mode: 'meaning',
      approval: {
        ...info,
        kind,
        settings: {
          endpoint,
          model,
          queryPrefix,
          documentPrefix,
          dimensions: settings.dimensions,
          needsKey: settings.needsKey === true,
        },
      },
    };
  } catch {
    return OFF;
  }
};

export function getRecallSettings(session?: string): RecallSettingsValue {
  if (!session) return OFF;
  try {
    const raw = localStorage.getItem(key(session));
    const old = values.get(session);
    if (old?.raw === raw) return old.value;
    const value = parse(raw);
    values.set(session, { raw, value });
    return value;
  } catch {
    return OFF;
  }
}
export const setRecallSettings = (session: string, value: RecallSettingsValue) => {
  const raw = JSON.stringify(value);
  localStorage.setItem(key(session), raw);
  values.set(session, { raw, value });
  listeners.get(session)?.forEach((notify) => notify());
};
export const clearRecallSettings = (session: string) => {
  try {
    localStorage.removeItem(key(session));
  } catch {
    /* Storage may be unavailable during logout. */
  }
  values.delete(session);
  listeners.get(session)?.forEach((notify) => notify());
};
export const useRecallSettings = (session?: string) =>
  useSyncExternalStore(
    useCallback(
      (notify) => {
        if (!session) return () => undefined;
        const group = listeners.get(session) ?? new Set();
        group.add(notify);
        listeners.set(session, group);
        const storage = (event: StorageEvent) => {
          if (!event.key || event.key === key(session)) notify();
        };
        window.addEventListener('storage', storage);
        return () => {
          window.removeEventListener('storage', storage);
          group.delete(notify);
          if (!group.size) listeners.delete(session);
        };
      },
      [session]
    ),
    () => getRecallSettings(session),
    () => OFF
  );
