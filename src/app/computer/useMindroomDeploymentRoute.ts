import { useMemo } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  getClientConfig,
  useOptionalClientConfig,
  type ClientConfig,
} from '../config/useClientConfig';
import { trimTrailingSlash } from '../lib/common';
import { parseHttpUrl } from '../lib/httpUrl';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { createSessionId, getActiveSession } from '../matrix/session/sessions';
import { resolveComputerApiUrl } from './api';
import { isDirectOriginEligible } from './mindroomTransport';

const isHomeserverBaseUrl = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^https?:\/\/[^/@]+(?:\/|$)/i.test(value) &&
  !/[\s\\?#]/.test(value) &&
  !!parseHttpUrl(value);

const deploymentOrigin = (
  mx: MatrixClient,
  config: ClientConfig | undefined,
  sessionId: string
): string | undefined => {
  const active = getActiveSession();
  const list: unknown = config?.homeserverList;
  const homeservers: unknown[] = Array.isArray(list) ? Array.from(list) : [];
  const baseUrl = mx.getHomeserverUrl();
  if (
    isClientDeactivated(mx) ||
    active?.sessionId !== sessionId ||
    !active.deviceId ||
    active.deviceId !== mx.getDeviceId() ||
    !mx.getAccessToken() ||
    !isHomeserverBaseUrl(baseUrl) ||
    !homeservers.every(isHomeserverBaseUrl)
  ) {
    return undefined;
  }
  const normalizedBaseUrl = trimTrailingSlash(baseUrl);
  if (!homeservers.some((url) => trimTrailingSlash(url) === normalizedBaseUrl)) return undefined;

  const apiUrl: unknown = config?.mindroom?.computers?.apiUrl;
  const origin = isHomeserverBaseUrl(apiUrl) ? resolveComputerApiUrl(apiUrl) : undefined;
  return origin && isDirectOriginEligible(origin) ? origin : undefined;
};

/** The configured direct route for the active account, rechecked at dispatch. */
export const useMindroomDeploymentRoute = (mx?: MatrixClient) => {
  const config = useOptionalClientConfig();
  const baseUrl = mx?.getHomeserverUrl();
  const userId = mx?.getUserId();
  const sessionId =
    userId && isHomeserverBaseUrl(baseUrl) ? createSessionId(baseUrl, userId) : undefined;
  const origin = mx && sessionId ? deploymentOrigin(mx, config, sessionId) : undefined;
  return useMemo(
    () =>
      mx && sessionId && origin
        ? {
            mx,
            origin,
            authorize: () => deploymentOrigin(mx, getClientConfig(), sessionId) === origin,
          }
        : undefined,
    [mx, sessionId, origin]
  );
};
