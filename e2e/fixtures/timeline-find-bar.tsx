import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import 'folds/dist/style.css';
import '../../src/index.css';
import '../../src/app/i18n/i18n';
import { applyThemeToDom } from '../../src/app/theme/themeBootstrap';
import { LightTheme } from '../../src/app/theme/useTheme';
import { TimelineFindBar } from '../../src/app/timeline/find/TimelineFindBar';

applyThemeToDom(LightTheme);
const params = new URLSearchParams(location.search);
const state = params.get('state');
const hasMatches = state === 'matches';
const zoom = params.get('zoom');
if (zoom === '125' || zoom === '150') document.documentElement.style.fontSize = `${zoom}%`;
const noop = () => undefined;

function Fixture() {
  const [query, setQuery] = useState(hasMatches ? 'Lighthouse' : 'Missing phrase');
  const [open, setOpen] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);
  return open ? (
    <TimelineFindBar
      inputRef={inputRef}
      query={query}
      onQueryChange={setQuery}
      matchCount={hasMatches ? 2 : 0}
      activeIndex={hasMatches ? 0 : -1}
      hasMoreOlder={state === 'searching' || state === 'loading'}
      searchingOlder={state === 'searching'}
      loadingOlder={state === 'loading'}
      onLoadOlder={noop}
      onPrevious={noop}
      onNext={noop}
      onClose={() => setOpen(false)}
    />
  ) : null;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
