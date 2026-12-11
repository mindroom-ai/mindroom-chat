import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBridge, DesktopProfilesBridge, DesktopResult } from '../lib/desktopBridge';

type ProfileList = Extract<
  Awaited<ReturnType<DesktopProfilesBridge['list']>>,
  { ok: true }
>['value'];
export type ProfileRow = ProfileList['profiles'][number];

export function useDesktopProfiles(bridge: DesktopBridge, profiles: DesktopProfilesBridge) {
  const [list, setList] = useState<ProfileList>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const requestId = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const result = await profiles.list();
      if (id !== requestId.current) return;
      if (result.ok) setList(result.value);
      else setError(result.code);
    } catch {
      if (id === requestId.current) setError('INTERNAL_ERROR');
    }
  }, [profiles]);
  useEffect(() => {
    void refresh();
    const unsubscribe = bridge.onShellEvent((event) => {
      if (event.type === 'profiles-changed') void refresh();
    });
    return () => {
      unsubscribe();
      requestId.current += 1;
    };
  }, [bridge, refresh]);
  const run = async <T>(action: () => Promise<DesktopResult<T>>, done?: (value: T) => void) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await action();
      if (result.ok) done?.(result.value);
      else setError(result.code);
    } catch {
      setError('INTERNAL_ERROR');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return { list, error, busy, run, refresh, clearError: () => setError(undefined) };
}
