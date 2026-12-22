import { useCallback, useEffect, useMemo, useState } from 'react';
import { keepPreviousData, skipToken, useMutation, useQuery } from '@tanstack/react-query';
import { useSetAtom } from 'jotai';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { usePageResume } from '../../lib/hooks/usePageResume';
import {
  duringClient,
  useReminderQueryContext,
  useRemindersRoute,
} from '../../messages/reminders/useReminders';
import { useRemindersTransports } from '../../messages/reminders/useRemindersTransport';
import { readPersonalStatus, writePersonalStatus, type PersonalStatusInput } from './api';
import { PersonalStatusDialog } from './PersonalStatusDialog';
import { personalStatusAtom } from './personalStatusState';

/**
 * Keeps the person's status current for the account menu and the bar under the room header, and
 * shows its dialog. It asks the server that has their reminders: the same routes and sign-in.
 */
export default function PersonalStatusHost() {
  const { candidates, discoveryPending } = useRemindersTransports();
  // The first server found is kept for the session, so choose only once all are known.
  const found = useRemindersRoute(discoveryPending ? [] : candidates);
  const { mx, client, key, route } = useReminderQueryContext(
    found.availability === 'available' ? found.route : undefined
  );
  const queryKey = [...key, 'personal-status'];
  const { data, refetch } = useQuery({
    queryKey,
    queryFn: route
      ? ({ signal }) => duringClient(mx, client, (s) => readPersonalStatus(route, s), signal)
      : skipToken,
    placeholderData: keepPreviousData,
    retry: false,
    refetchInterval: ({ state }) => (state.data === 'unsupported' ? false : 60_000),
    refetchOnWindowFocus: false,
  });
  const { mutateAsync: save } = useMutation({
    networkMode: 'always',
    mutationFn: (input: PersonalStatusInput | null) =>
      route
        ? duringClient(mx, client, (signal) => writePersonalStatus(route, input, signal))
        : Promise.reject(new Error('No server has the personal status.')),
    onSuccess: async (saved) => {
      // An answer from before the save must not replace it.
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, saved);
    },
  });

  const connected = !!route;
  const refresh = useCallback(() => {
    if (connected) void refetch({ cancelRefetch: false });
  }, [connected, refetch]);
  usePageResume(refresh);

  const supported = connected && data !== undefined && data !== 'unsupported';
  const saved = supported ? data : null;
  const endsAt = saved ? Date.parse(saved.expires_at) : 0;
  const status = endsAt > Date.now() ? saved : null;
  const [, noteEnd] = useForceUpdate();
  useEffect(() => {
    const timer = endsAt ? setTimeout(noteEnd, endsAt - Date.now() + 50) : undefined;
    return () => clearTimeout(timer);
  }, [endsAt, noteEnd]);

  const [dialog, setDialog] = useState<{ opener?: HTMLElement }>();
  const control = useMemo(
    () =>
      supported
        ? { status, save, refresh, edit: (opener?: HTMLElement) => setDialog({ opener }) }
        : undefined,
    [supported, status, save, refresh]
  );
  const publish = useSetAtom(personalStatusAtom);
  useEffect(() => {
    publish(control);
    return () => publish(undefined);
  }, [control, publish]);

  return (
    dialog && (
      <PersonalStatusDialog
        status={status}
        save={save}
        opener={dialog.opener}
        onClose={() => setDialog(undefined)}
      />
    )
  );
}
