import {
  ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Box, Spinner, Text, config } from 'folds';
import { KitButton } from '../ui/kit/Button';
import { Dialog } from '../ui/glass/GlassPrimitives';
import { useTranslation } from 'react-i18next';
import type { MatrixClient } from 'matrix-js-sdk';
import { SplashScreen } from '../ui/splash/SplashScreen';
import { MindRoomSplashScreen } from '../ui/splash/BrandedSplashScreen';
import { SpecVersionsProvider } from '../matrix/hooks/useSpecVersions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { listSessions } from '../matrix/session/sessions';
import { specVersions, type SpecVersions as ServerSpecVersions } from '../matrix/cs-api';
import { readCachedSpecVersions, writeCachedSpecVersions } from '../matrix/cachedSpecVersions';
import { useOptionalClientConfig } from '../config/useClientConfig';
import { getLoginPath, getOriginBaseUrl } from '../routes/pathUtils';
import { withAddAccountSearchIf } from '../navigation/addAccount';
import { cancelConnectingSession } from '../account/lifecycle/initMatrix';

const EMPTY_SPEC_VERSIONS: ServerSpecVersions = { versions: [] };

type ProbeScope = { baseUrl: string; userId: string | undefined };
type ProbeAttempt = { request: typeof fetch; cachedContentAtStart: boolean };
type ProbeOutcome =
  | { status: 'ready'; versions: ServerSpecVersions }
  | ({ status: 'failed'; continued: boolean } & ProbeAttempt);

type CacheRecovery = { busy: boolean; clearing: boolean; clearCache: () => void };

type SpecVersionsProps = {
  baseUrl: string;
  /**
   * Whether the client may show cached rooms before the server answered. On a
   * cache miss the children then render without capabilities until it does.
   */
  allowCachedContent?: boolean;
  mx?: MatrixClient;
  onCancellingChange?: (cancelling: boolean) => void;
  cacheRecovery: CacheRecovery;
  children?: ReactNode;
};

/** Fetches with the active session's access token, so servers that require auth for /versions answer. */
const useSessionRequest = (accessToken: string | undefined): typeof fetch =>
  useCallback<typeof fetch>(
    (input, init) =>
      fetch(input, {
        ...init,
        headers: accessToken
          ? {
              ...(init?.headers as Record<string, string> | undefined),
              Authorization: `Bearer ${accessToken}`,
            }
          : init?.headers,
      }),
    [accessToken]
  );

/** The branded splash says what it waits for; its column already holds the one spinner. */
function ConnectingSplash({
  onCancel,
  cancelling = false,
  recoveryBusy = false,
}: {
  onCancel?: () => void;
  cancelling?: boolean;
  recoveryBusy?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <MindRoomSplashScreen message={t('sharedUi.specVersions.connectingToServer')}>
      {onCancel && (
        <KitButton
          disabled={cancelling || recoveryBusy}
          before={cancelling ? <Spinner size="100" variant="Secondary" /> : undefined}
          onClick={onCancel}
        >
          <Text as="span" size="B300">
            {t('sharedUi.specVersions.cancelAndReturnToSignIn')}
          </Text>
        </KitButton>
      )}
    </MindRoomSplashScreen>
  );
}

/** The label inside a recovery button. */
const RecoveryLabel = ({ children }: { children: string }) => (
  <Text as="span" size="B400">
    {children}
  </Text>
);

type ConnectionErrorProps = {
  baseUrl: string;
  onRetry: () => void;
  onContinue: () => void;
  cacheRecovery: CacheRecovery;
};

/** The homeserver did not answer `/versions`: retry, go on without it, or start from scratch. */
function ConnectionError({ baseUrl, onRetry, onContinue, cacheRecovery }: ConnectionErrorProps) {
  const { t } = useTranslation();
  const { busy, clearing, clearCache } = cacheRecovery;
  const clearLabel = clearing
    ? t('sharedUi.specVersions.clearing')
    : t('sharedUi.specVersions.clearCacheAndReload');
  const problem = t(
    'sharedUi.specVersions.unableToConnectToTheHomeserverTheHomeserverOrYourInternetConnection',
    { server: baseUrl }
  );

  return (
    <SplashScreen>
      <Box direction="Column" justifyContent="Center" alignItems="Center" gap="400" grow="Yes">
        <Dialog>
          <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
            <Text>{problem}</Text>
            <KitButton size="lg" fill="Solid" fullWidth tone="critical" onClick={onRetry}>
              <RecoveryLabel>{t('sharedUi.specVersions.retry')}</RecoveryLabel>
            </KitButton>
            <KitButton size="lg" fullWidth onClick={onContinue}>
              <RecoveryLabel>{t('sharedUi.specVersions.continue')}</RecoveryLabel>
            </KitButton>
            <KitButton
              size="lg"
              fullWidth
              disabled={busy}
              before={clearing ? <Spinner size="100" variant="Secondary" /> : undefined}
              onClick={clearCache}
            >
              <RecoveryLabel>{clearLabel}</RecoveryLabel>
            </KitButton>
          </Box>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}

/**
 * Provides the homeserver's `/_matrix/client/versions` to the client. With a
 * cached answer for this account the client renders at once and the cache
 * refreshes in the background; otherwise it waits for the server, unless
 * cached rooms may already show or the user chooses Continue.
 * The same request runs even when cached rooms arrive mid-start.
 */
export function SpecVersions({
  baseUrl,
  allowCachedContent = false,
  mx,
  onCancellingChange,
  cacheRecovery,
  children,
}: SpecVersionsProps) {
  const session = useActiveSession();
  const hashRouter = useOptionalClientConfig()?.hashRouter;
  const userId = session?.userId;
  const request = useSessionRequest(session?.accessToken);
  const [cancelling, setCancelling] = useState(false);
  const cancellingRef = useRef(false);

  const cachedVersions = useMemo(
    () => (userId ? readCachedSpecVersions(baseUrl, userId) : undefined),
    [baseUrl, userId]
  );
  const [probe, setProbe] = useState<ProbeScope & { outcome: ProbeOutcome }>();
  const outcome = probe?.baseUrl === baseUrl && probe.userId === userId ? probe.outcome : undefined;
  const canShowCachedContent = cachedVersions !== undefined || allowCachedContent;
  const continued = outcome?.status === 'failed' && outcome.continued;
  const showWithoutProbe = canShowCachedContent || continued;
  // Continue changes presentation without consuming recovery on restore or credential rotation.
  const canRecover = outcome?.status === 'failed' && !outcome.cachedContentAtStart;
  const recoverAfterRestore = canShowCachedContent && canRecover;
  // Keep this reason if rooms arrive while the new credential's request is pending.
  const retryAfterCredentials = canRecover && outcome.request !== request;
  const probeReason =
    cancelling || (!userId && canShowCachedContent)
      ? undefined
      : retryAfterCredentials
        ? 'credentials'
        : recoverAfterRestore
          ? 'restore'
          : outcome === undefined
            ? 'startup'
            : undefined;

  // Sample cached content at launch without making restoration restart a pending request.
  const snapshotAttempt = useEffectEvent((startedWith: typeof fetch): ProbeAttempt => {
    return { request: startedWith, cachedContentAtStart: canShowCachedContent };
  });
  const acceptProbe = useEffectEvent(
    (scope: ProbeScope, attempt: ProbeAttempt, result: ServerSpecVersions | null) => {
      if (
        cancelling ||
        scope.baseUrl !== baseUrl ||
        scope.userId !== userId ||
        attempt.request !== request
      )
        return;
      if (!result) {
        setProbe({
          ...scope,
          outcome: { status: 'failed', ...attempt, continued },
        });
        return;
      }
      if (userId && result.versions.length > 0) writeCachedSpecVersions(baseUrl, userId, result);
      // A background refresh that lists no versions cannot enable features.
      const versions =
        showWithoutProbe && result.versions.length === 0 ? EMPTY_SPEC_VERSIONS : result;
      setProbe({ ...scope, outcome: { status: 'ready', versions } });
    }
  );

  useEffect(() => {
    if (!probeReason) return undefined;
    const controller = new AbortController();
    const attempt = snapshotAttempt(request);
    const settle = (result: ServerSpecVersions | null) => {
      if (!controller.signal.aborted) acceptProbe({ baseUrl, userId }, attempt, result);
    };
    void specVersions(request, baseUrl, undefined, controller.signal).then(settle, () =>
      settle(null)
    );
    return () => controller.abort();
  }, [baseUrl, probeReason, request, userId]);

  const handleCancel = session
    ? () => {
        if (cancellingRef.current || cacheRecovery.busy) return;
        cancellingRef.current = true;
        setCancelling(true);
        onCancellingChange?.(true);
        const otherAccounts = listSessions().some(
          (stored) => stored.sessionId !== session.sessionId
        );
        const loginHref = `${getOriginBaseUrl(hashRouter)}${withAddAccountSearchIf(
          getLoginPath(session.baseUrl),
          otherAccounts
        )}`;
        cancelConnectingSession(session, loginHref, mx).catch(() => {
          cancellingRef.current = false;
          setCancelling(false);
          onCancellingChange?.(false);
        });
      }
    : undefined;

  if (cancelling) {
    return <ConnectingSplash onCancel={handleCancel} cancelling />;
  }

  if (!showWithoutProbe) {
    if (!outcome || retryAfterCredentials)
      return <ConnectingSplash onCancel={handleCancel} recoveryBusy={cacheRecovery.busy} />;
    if (outcome.status === 'failed') {
      return (
        <ConnectionError
          baseUrl={baseUrl}
          cacheRecovery={cacheRecovery}
          onRetry={() => setProbe(undefined)}
          onContinue={() => setProbe({ baseUrl, userId, outcome: { ...outcome, continued: true } })}
        />
      );
    }
  }

  const versions = outcome?.status === 'ready' ? outcome.versions : EMPTY_SPEC_VERSIONS;
  return <SpecVersionsProvider value={cachedVersions ?? versions}>{children}</SpecVersionsProvider>;
}
