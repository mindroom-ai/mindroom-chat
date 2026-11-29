import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { getSpaceThreadsDraftKey, spaceThreadsHasDraftAtom } from '../../composer/roomInputDrafts';
import { useInitialClientCatchup } from '../../matrix/hooks/useInitialClientCatchup';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useServerSyncApplied } from '../../matrix/hooks/useServerSyncApplied';
import { AllThreadsContent } from './AllThreadsView';
import { ALL_THREADS_SCOPE, ALL_THREADS_SCOPE_KEY } from './roomCatalog';
import { useAllThreadsController } from './useAllThreadsController';

// The latch belongs to the signed-in client, not the route mount. It is discarded at sign-out.
const clientsWithActivity = new WeakSet<MatrixClient>();

export function HomeAllThreadsPage({
  welcome,
  onboardingSlot,
}: {
  welcome: ReactNode;
  onboardingSlot?: ReactNode;
}) {
  const mx = useMatrixClient();
  const serverSyncApplied = useServerSyncApplied(mx);
  const catchingUp = useInitialClientCatchup(mx);
  const controller = useAllThreadsController(ALL_THREADS_SCOPE, !serverSyncApplied || catchingUp);
  const draftKey = getSpaceThreadsDraftKey(mx.getSafeUserId(), ALL_THREADS_SCOPE_KEY);
  const hasDraft = useAtomValue(useMemo(() => spaceThreadsHasDraftAtom(draftKey), [draftKey]));
  const hasThreads = controller.unfilteredThreadCount > 0;
  const hasActivity = hasThreads || hasDraft;
  useLayoutEffect(() => {
    if (hasActivity) clientsWithActivity.add(mx);
  }, [hasActivity, mx]);

  // A cold room-only snapshot is not yet an active overview: show its loading state without
  // briefly mounting the room toolbar or composer before deciding whether to show Welcome.
  const showActiveHome =
    hasActivity ||
    clientsWithActivity.has(mx) ||
    Boolean(controller.result.effectiveFilterState.scope);
  const showWelcome = controller.isSettled && !showActiveHome;
  const [welcomeClient, setWelcomeClient] = useState<MatrixClient>();
  useLayoutEffect(() => {
    if (showWelcome) setWelcomeClient(mx);
  }, [mx, showWelcome]);
  // Once Welcome is shown, keep its composer mounted for this visit. A room joining or a
  // question's local echo can change the index before Ask has opened the new thread.
  if (showWelcome || welcomeClient === mx) return welcome;
  return (
    <AllThreadsContent
      scope={ALL_THREADS_SCOPE}
      controller={controller}
      showRoomControls={showActiveHome}
      onboardingSlot={showActiveHome ? onboardingSlot : undefined}
    />
  );
}
