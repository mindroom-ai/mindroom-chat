import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { getActivitySearchParams } from '../routes/pathSearchParam';
import { matchesIndexPath } from '../routes/pathUtils';
import { ACTIVITY_PATH } from '../routes/paths';
import { isSupplementalView, type ActivityView } from './ActivityListChrome';

/** The Activity index owns deep links; beside rooms and in overlays the selection is local. */
export function useActivityViewTab(syncToUrl: boolean) {
  const location = useLocation();
  const navigate = useNavigate();
  const onIndex = syncToUrl && matchesIndexPath(location.pathname, ACTIVITY_PATH);
  const searchTab = onIndex
    ? getActivitySearchParams(new URLSearchParams(location.search)).tab
    : undefined;
  const indexKey = onIndex ? location.key : undefined;
  const [activeView, setActiveView] = useState<ActivityView>(searchTab ?? 'all');
  const [arrival, setArrival] = useState({ key: indexKey, tab: searchTab });
  if (arrival.key !== indexKey || arrival.tab !== searchTab) {
    setArrival({ key: indexKey, tab: searchTab });
    if (onIndex) {
      if (searchTab) setActiveView(searchTab);
      // A local filter switch already selected an ordinary view before removing the URL tab.
      else if (isSupplementalView(activeView)) setActiveView('all');
    }
  }

  const selectView = (next: ActivityView) => {
    setActiveView(next);
    if (!onIndex) return;
    const nextTab = isSupplementalView(next) ? next : undefined;
    if (nextTab === searchTab) return;
    const search = new URLSearchParams(location.search);
    if (nextTab) search.set('tab', nextTab);
    else search.delete('tab');
    void navigate(
      { pathname: location.pathname, search: search.toString(), hash: location.hash },
      { replace: true, state: location.state }
    );
  };

  const tab = isSupplementalView(activeView) ? 'all' : activeView;
  return { activeView, selectView, tab };
}
