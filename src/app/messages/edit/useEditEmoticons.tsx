import { useAtomValue } from 'jotai';
import { useCallback, useState } from 'react';
import type { Editor } from 'slate';
import { EmoticonAutocomplete } from '../../editor/autocomplete/EmoticonAutocomplete';
import {
  AutocompletePrefix,
  getAutocompleteQuery,
  type AutocompleteQuery,
} from '../../editor/autocomplete/autocompleteQuery';
import { getPrevWorldRange } from '../../editor/utils';
import { useImagePackRooms } from '../../emoji/useImagePackRooms';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';

/** `:shortcode` suggestions from the room's, its spaces' and the server's packs. */
export function useEditEmoticons(editor: Editor, roomId: string) {
  const packRooms = useImagePackRooms(roomId, useAtomValue(roomToParentsAtom));
  const [query, setQuery] = useState<AutocompleteQuery<string>>();
  const [shown, setShown] = useState(false);
  const close = useCallback(() => setQuery(undefined), []);
  const sync = useCallback(() => {
    const range = getPrevWorldRange(editor);
    setQuery(
      range ? getAutocompleteQuery(editor, range, [AutocompletePrefix.Emoticon]) : undefined
    );
  }, [editor]);

  return {
    close,
    sync,
    open: query !== undefined && shown,
    menu: query && (
      <EmoticonAutocomplete
        editor={editor}
        query={query}
        packRooms={packRooms}
        onSuggestionsChange={setShown}
        requestClose={close}
      />
    ),
  };
}
