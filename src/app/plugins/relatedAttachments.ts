import { useMemo } from 'react';
import type { ClientConfig } from '../config/useClientConfig';
import { isPluginEnabled, usePluginClientConfig } from './pluginConfig';
import { registeredPlugins } from './registry';

export { isRelatedAttachmentKey } from './relatedAttachmentKey';

const EMPTY_KEYS: readonly string[] = Object.freeze([]);

/** In build order, so the first declared identity on a message takes precedence. */
export const getEnabledRelatedAttachmentKeys = (
  config: ClientConfig | undefined
): readonly string[] => {
  const keys = new Set<string>();
  for (const plugin of registeredPlugins) {
    if (plugin.relatedAttachmentKeys?.length && isPluginEnabled(config, plugin.id)) {
      plugin.relatedAttachmentKeys.forEach((key) => keys.add(key));
    }
  }
  return keys.size ? Object.freeze([...keys]) : EMPTY_KEYS;
};

export const useRelatedAttachmentKeys = (): readonly string[] => {
  const config = usePluginClientConfig();
  return useMemo(() => getEnabledRelatedAttachmentKeys(config), [config]);
};
