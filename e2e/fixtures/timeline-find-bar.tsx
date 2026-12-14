import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import 'folds/dist/style.css';
import '../../src/index.css';
import '../../src/app/i18n/i18n';
import { applyThemeToDom } from '../../src/app/theme/themeBootstrap';
import { LightTheme } from '../../src/app/theme/useTheme';
import { TimelineFindBar } from '../../src/app/timeline/find/TimelineFindBar';

applyThemeToDom(LightTheme);
const state = new URLSearchParams(location.search).get('state');
const noop = () => undefined;

function Fixture() {
  const [query, setQuery] = useState('Missing phrase');
  const [open, setOpen] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);
  return open ? (
    <TimelineFindBar
      inputRef={inputRef}
      query={query}
      onQueryChange={setQuery}
      matchCount={0}
      activeIndex={-1}
      hasMoreOlder={state !== 'empty'}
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
