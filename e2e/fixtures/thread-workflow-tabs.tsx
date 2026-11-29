import { createRoot } from 'react-dom/client';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import i18n from '../../src/app/i18n/i18n';
import { LightTheme } from '../../src/app/theme/useTheme';
import { applyThemeToDom } from '../../src/app/theme/themeBootstrap';
import { RoomThreadOverview } from '../../src/app/threads/overview/RoomThreadOverview';

applyThemeToDom(LightTheme);
const noop = () => {};

// Production toolbar with a deliberately large thread count, without creating hundreds of Matrix events.
function Fixture() {
  return (
    <RoomThreadOverview
      hasMindroomAgents
      threadCount={999}
      totalThreadCount={3996}
      state={{
        resolved: 'any',
        snoozed: 'any',
        streaming: 'any',
        scheduled: 'any',
        unread: 'any',
        idle: 'any',
        sortBy: 'natural',
        sortDirection: 'desc',
        tags: new Map(),
        freeText: '',
        unsupportedQuery: '',
        statusMode: 'and',
      }}
      availableTags={['review']}
      onSortDirectionChange={noop}
      onToggleThreadSortFreeze={noop}
      onReset={noop}
      onClearTags={noop}
      onRemoveTag={noop}
      onAddTag={noop}
      onSearchQueryChange={noop}
    />
  );
}

void i18n.changeLanguage(new URLSearchParams(location.search).get('lang') ?? 'en').then(() => {
  createRoot(document.getElementById('root')!).render(<Fixture />);
});
