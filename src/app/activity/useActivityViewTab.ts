import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { getActivitySearchParams } from '../routes/pathSearchParam';
import { isSupplementalView, type ActivityView } from './ActivityListChrome';

/** Syncs supplemental views on the Activity page without changing local filters in overlays. */
export function useActivityViewTab({
  syncToUrl,
  remindersAvailable,
  remindersLoading,
}: {
  syncToUrl: boolean;
  remindersAvailable: boolean;
  remindersLoading: boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const searchTab = syncToUrl
    ? getActivitySearchParams(new URLSearchParams(location.search)).tab
    : undefined;
  const [view, setView] = useState<ActivityView>(searchTab ?? 'all');
  const [previousTab, setPreviousTab] = useState(searchTab);
  if (previousTab !== searchTab) {
    setPreviousTab(searchTab);
    if (searchTab) setView(searchTab);
    // Back can leave a supplemental tab at any Activity URL. An explicit local filter switch
    // already set the ordinary view before removing the tab parameter, so keep that selection.
    else if (isSupplementalView(view)) setView('all');
  }

  const replaceTab = useCallback(
    (tab: typeof searchTab) => {
      const search = new URLSearchParams(location.search);
      if (tab) search.set('tab', tab);
      else search.delete('tab');
      void navigate(
        { pathname: location.pathname, search: search.toString(), hash: location.hash },
        { replace: true, state: location.state }
      );
    },
    [location, navigate]
  );
  const selectView = (next: ActivityView) => {
    setView(next);
    if (!syncToUrl) return;
    const nextTab = isSupplementalView(next) ? next : undefined;
    if (nextTab !== searchTab) replaceTab(nextTab);
  };

  const remindersUnavailable = view === 'reminders' && !remindersAvailable && !remindersLoading;
  useEffect(() => {
    if (!remindersUnavailable) return;
    setView('all');
    if (searchTab === 'reminders') replaceTab(undefined);
  }, [remindersUnavailable, replaceTab, searchTab]);

  const activeView = remindersUnavailable ? 'all' : view;
  const tab = isSupplementalView(activeView) ? 'all' : activeView;
  return { activeView, selectView, tab };
}
