import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBridge, DesktopProfilesBridge, DesktopResult } from '../lib/desktopBridge';

type ProfileList = Extract<
  Awaited<ReturnType<DesktopProfilesBridge['list']>>,
  { ok: true }
>['value'];
export type ProfileRow = ProfileList['profiles'][number];

export function useDesktopProfiles(bridge: DesktopBridge | undefined, profiles = bridge?.profiles) {
  const [list, setList] = useState<ProfileList>();
  const [listError, setListError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const requestId = useRef(0);
  const refresh = useCallback(async () => {
    if (!profiles) return;
    const id = ++requestId.current;
    try {
      const result = await profiles.list();
      if (id !== requestId.current) return;
      if (result.ok) setList(result.value);
      setListError(result.ok ? undefined : result.code);
    } catch {
      if (id === requestId.current) setListError('INTERNAL_ERROR');
    }
  }, [profiles]);
  useEffect(() => {
    if (!bridge || !profiles) return undefined;
    void refresh();
    const unsubscribe = bridge.onShellEvent((event) => {
      if (event.type === 'profiles-changed') void refresh();
    });
    return () => {
      unsubscribe();
      requestId.current += 1;
    };
  }, [bridge, profiles, refresh]);
  const run = async <T>(action: () => Promise<DesktopResult<T>>, done?: (value: T) => void) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setActionError(undefined);
    try {
      const result = await action();
      if (result.ok) done?.(result.value);
      else setActionError(result.code);
    } catch {
      setActionError('INTERNAL_ERROR');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const clearError = () => {
    setActionError(undefined);
    setListError(undefined);
  };
  return { profiles, list, error: actionError ?? listError, busy, run, refresh, clearError };
}
