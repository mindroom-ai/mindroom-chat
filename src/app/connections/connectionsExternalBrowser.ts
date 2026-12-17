import type { MouseEvent } from 'react';
import { isLoopbackOrigin } from '../computer/agentServer';
import { parseHttpUrl } from '../lib/httpUrl';
import { isCapacitorApp } from '../lib/nativeShell';

export async function openConnectionsSystemBrowser(url: string): Promise<void> {
  const { Browser } = await import('@capacitor/browser');
  await Browser.open({ url });
}

/** Leave validated web and Electron links to the trusted click on the actual anchor. */
export function openWorkspaceExternalLink(
  event: MouseEvent<HTMLAnchorElement>,
  target: string,
  onFailure: () => void
): void {
  const url = parseHttpUrl(target);
  if (
    !url ||
    url.username ||
    url.password ||
    url.href !== event.currentTarget.href ||
    (url.protocol === 'http:' && !isLoopbackOrigin(url.origin))
  ) {
    event.preventDefault();
    return;
  }
  if (isCapacitorApp() && !event.defaultPrevented) {
    event.preventDefault();
    void openConnectionsSystemBrowser(url.href).catch(onFailure);
  }
}
