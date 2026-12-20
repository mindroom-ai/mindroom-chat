import { useState } from 'react';
import {
  usePluginStorage,
  type AccountMenuSlotProps,
  type MessageDecorationProps,
} from '@mindroom/client-sdk/core';
import { ActionDialog, Button, TextField } from '@mindroom/client-sdk/ui';
import { Box, Icon, Icons } from 'folds';

export function ReadingBadge() {
  return <Icon size="50" src={Icons.Bookmark} />;
}

function ReadingNote({ close }: { close: () => void }) {
  const storage = usePluginStorage('example');
  const [note, setNote] = useState(() => storage.getItem('reading-note') ?? '');
  return (
    <Box
      as="form"
      direction="Column"
      gap="100"
      onSubmit={(event) => {
        event.preventDefault();
        if (storage.setItem('reading-note', note)) close();
      }}
    >
      <TextField
        label="Reading note"
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      <Button type="submit">Save note</Button>
    </Box>
  );
}

export function ReadingMenu({ closeMenu }: AccountMenuSlotProps) {
  return <ReadingNote close={closeMenu} />;
}

export function ReadingAnswer(props: MessageDecorationProps) {
  const { event, conversation, children, canReplaceWholeAnswer } = props;
  const [editing, setEditing] = useState(false);
  const summary = event.content['com.example.reading_aid'];
  if (typeof summary !== 'string') return children;
  return (
    <>
      {summary && canReplaceWholeAnswer ? <bdi>{summary}</bdi> : children}
      <Box alignItems="Center" gap="100" wrap="Wrap">
        <span>
          {conversation.isLatestInConversation
            ? 'Latest in loaded conversation'
            : 'A later message is loaded'}
        </span>
        <Button onClick={() => setEditing(true)}>Edit reading note</Button>
      </Box>
      {editing && (
        <ActionDialog label="Edit reading note" busy={false} onClose={() => setEditing(false)}>
          <ReadingNote close={() => setEditing(false)} />
        </ActionDialog>
      )}
    </>
  );
}
