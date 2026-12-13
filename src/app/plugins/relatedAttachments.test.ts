import { expect, it, vi } from 'vitest';
import { withDisabledPlugins, withPluginPreferences } from './pluginConfig';
import { pluginEntries } from './pluginEntries';
import { getEnabledRelatedAttachmentKeys, isRelatedAttachmentKey } from './relatedAttachments';

vi.mock('./pluginEntries', () => ({
  pluginEntries: [
    { id: 'one', plugin: { relatedAttachmentKeys: ['org.example.first'] } },
    {
      id: 'two',
      defaultEnabled: false,
      plugin: { relatedAttachmentKeys: ['org.example.second', 'org.example.first'] },
    },
  ],
}));

it('accepts only namespaced, non-reserved original content keys', () => {
  expect(isRelatedAttachmentKey('org.example.first')).toBe(true);
  for (const key of [
    null,
    2,
    '',
    'plain',
    'org.example.\tkey',
    'm.relates_to',
    'io.mindroom.submission',
    '__proto__',
    'prototype',
    'constructor',
  ]) {
    expect(isRelatedAttachmentKey(key)).toBe(false);
  }
});

it('keeps enabled keys in build order, honoring the effective config and sharing empty results', () => {
  const keys = (enabledPlugins: string[], disabledPlugins: string[] = []) =>
    getEnabledRelatedAttachmentKeys(
      withPluginPreferences(undefined, pluginEntries, { enabledPlugins, disabledPlugins })
    );
  expect(keys([])).toEqual(['org.example.first']);
  expect(keys(['two'])).toEqual(['org.example.first', 'org.example.second']);
  expect(keys(['two'], ['one'])).toEqual(['org.example.second', 'org.example.first']);
  const empty = keys([], ['one']);
  expect(empty).toEqual([]);
  expect(Object.isFrozen(empty)).toBe(true);
  expect(getEnabledRelatedAttachmentKeys(withDisabledPlugins(undefined, ['one', 'two']))).toBe(
    empty
  );
});
