import { useEffect, useSyncExternalStore } from 'react';
import {
  getMarkdownEngine,
  loadMarkdownEngine,
  subscribeMarkdownEngine,
} from '../../rich-text/markdown/loadMarkdownEngine';

export const loadLiveMarkdown = loadMarkdownEngine;

/** The HTML for live Markdown, or undefined until the renderer has loaded. */
export const renderLiveMarkdown = (
  md: string,
  options?: { commonMarkHtml?: boolean }
): string | undefined => getMarkdownEngine()?.renderLive(md, options?.commonMarkHtml);

const isReady = () => getMarkdownEngine() !== undefined;

/** Whether `renderLiveMarkdown` renders yet; starts loading it when `wanted`. */
export const useLiveMarkdownReady = (wanted = true): boolean => {
  const ready = useSyncExternalStore(subscribeMarkdownEngine, isReady);
  useEffect(() => {
    if (wanted && !ready) loadLiveMarkdown().catch(() => undefined);
  }, [ready, wanted]);
  return ready;
};
