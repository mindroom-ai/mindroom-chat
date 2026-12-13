import { Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import { SheetFooter, SheetTitleBar } from '../../ui/DialogChrome.css';
import { Dialog, Header } from '../../ui/glass/GlassPrimitives';
import { KitButton } from '../../ui/kit/Button';
import { SheetActions } from '../../ui/kit/PropertyList';

type ExploreTopicProps = {
  name: string;
  topic: string;
  close: () => void;
};

function ExploreTopic({ name, topic, close }: ExploreTopicProps) {
  const { t } = useTranslation();
  const closeLabel = t('sharedUi.textViewer.close');
  return (
    <Dialog
      style={{
        inlineSize: 'min(28rem, calc(100vi - 2rem))',
        maxInlineSize: 'none',
        maxBlockSize: 'calc(100dvb - 2rem)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <Header size="500" className={SheetTitleBar}>
        <Text as="h2" size="H4" truncate style={{ flexGrow: 1 }}>
          {name}
        </Text>
        <DialogCloseButton label={closeLabel} onClick={close} />
      </Header>
      <SheetScrollArea tabIndex={0}>
        <Text size="T300" style={{ padding: config.space.S400, overflowWrap: 'anywhere' }}>
          {topic}
        </Text>
      </SheetScrollArea>
      <div className={SheetFooter}>
        <SheetActions>
          <KitButton onClick={close}>{closeLabel}</KitButton>
        </SheetActions>
      </div>
    </Dialog>
  );
}

/** The room card's full topic in the dialog opened by the card. */
export const renderTopicText = (name: string, topic: string, close: () => void) => (
  <ExploreTopic name={name} topic={topic} close={close} />
);
