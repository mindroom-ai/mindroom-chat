import type { ComponentType } from 'react';
import type { Room } from 'matrix-js-sdk';
import type { ClientConfig } from '../config/useClientConfig';
import { isRecord } from '../lib/isRecord';
import type { CallTranscript } from '../matrix/protocol/callTranscript';
import { isPluginEnabled } from './pluginDeploymentConfig';
import type { RegisteredPlugin } from './registry';

/** The transcript as parsed and validated by the call card, and the room it was posted in. */
export type CallTranscriptActionProps = {
  room: Room;
  transcript: CallTranscript;
  /** The Matrix event ID of the source message, if available. */
  readonly eventId?: string;
};

export type CallTranscriptAction = {
  /** Unique among this plugin's transcript actions. */
  id: string;
  Component: ComponentType<CallTranscriptActionProps>;
};

const isCallTranscriptAction = (value: unknown): value is CallTranscriptAction =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  value.id !== '' &&
  value.id === value.id.trim() &&
  (typeof value.Component === 'function' ||
    (isRecord(value.Component) && typeof value.Component.$$typeof === 'symbol'));

/** Plugins are not type-checked by the build. Keep the first valid action for each ID. */
export const registerCallTranscriptActions = (value: unknown): readonly CallTranscriptAction[] => {
  const actions = new Map<string, CallTranscriptAction>();
  if (Array.isArray(value)) {
    for (const action of value) {
      if (isCallTranscriptAction(action) && !actions.has(action.id)) {
        actions.set(action.id, Object.freeze({ ...action }));
      }
    }
  }
  return Object.freeze([...actions.values()]);
};

/** Actions from enabled plugins in build order, keyed by plugin and action ID. */
export const enabledCallTranscriptActions = (
  plugins: readonly RegisteredPlugin[],
  config: ClientConfig | undefined
): { key: string; tag: string; Component: CallTranscriptAction['Component'] }[] =>
  plugins
    .filter(
      (plugin) => plugin.callTranscriptActions.length > 0 && isPluginEnabled(config, plugin.id)
    )
    .flatMap(({ id, tag, callTranscriptActions }) =>
      callTranscriptActions.map((action) => ({
        key: `${id}/${action.id}`,
        tag,
        Component: action.Component,
      }))
    );
