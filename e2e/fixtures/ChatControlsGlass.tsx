import { useState } from 'react';
import { Box, Icon, Icons, Text, color } from 'folds';
import { KitButton } from '../../src/app/ui/kit/Button';
import { Chip, IconButton } from '../../src/app/ui/glass/GlassPrimitives';
import { VoiceRecordingCapsule } from '../../src/app/composer/voice/VoiceRecordingCapsule';
import { FloatingAction } from '../../src/app/timeline/RoomTimelineOverlays';
import { CollapsibleMessage } from '../../src/app/timeline/CollapsibleMessage';
import { MFile } from '../../src/app/messages/content/MsgTypeRenderers';
import { UrlPreview } from '../../src/app/messages/url-preview/UrlPreview';
import * as previewCss from '../../src/app/messages/url-preview/UrlPreview.css';
import {
  UploadCard,
  UploadCardError,
  UploadCardProgress,
} from '../../src/app/composer/upload/UploadCard';
import { UploadBoard, UploadBoardContent } from '../../src/app/composer/upload/UploadBoard';
import { PasteAttachmentContent } from '../../src/app/messages/content/PasteAttachmentContent';
import { MsgType } from 'matrix-js-sdk';

const workbookMimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const archiveName = 'ridge-survey-observations-and-photos-from-the-north-trail.json.zip';

export function ChatControlsGlass() {
  const [paused, setPaused] = useState(false);
  const [action, setAction] = useState('');
  return (
    <main
      style={{
        minHeight: '100vh',
        padding: 16,
        backgroundColor: color.Surface.Container,
        color: color.Surface.OnContainer,
      }}
    >
      <div
        style={{
          display: 'grid',
          // minmax(0, 1fr) lets long labels shrink instead of widening the column
          gridTemplateColumns: 'minmax(0, 1fr)',
          gap: 18,
          maxWidth: 600,
          margin: '0 auto',
        }}
      >
        <section
          data-testid="floating-controls"
          style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}
        >
          <Text size="H4">Recording and floating controls</Text>
          <div data-testid="recording">
            <VoiceRecordingCapsule
              phase={paused ? 'paused' : 'recording'}
              elapsedMs={12000}
              waveform={[0.1, 0.3, 0.6, 0.4, 0.8, 0.5, 0.2, 0.7, 0.9, 0.3]}
              canPause
              onPause={() => setPaused(true)}
              onResume={() => setPaused(false)}
              onDiscard={() => setAction('Recording discarded')}
            />
          </div>
          <div data-testid="recovered-recording">
            <VoiceRecordingCapsule
              phase="idle"
              elapsedMs={42000}
              waveform={[0.1, 0.3, 0.6, 0.4, 0.8, 0.5, 0.2, 0.7, 0.9, 0.3]}
              canPause
              hasPendingSend
              recovered
              onPause={() => undefined}
              onResume={() => undefined}
              onDiscard={() => setAction('Recording discarded')}
            />
          </div>
          <div data-testid="disclosure">
            <CollapsibleMessage forceOverflowing>
              <Text as="p">A longer message can be expanded without leaving the conversation.</Text>
            </CollapsibleMessage>
          </div>
          <div data-testid="expanded-disclosure">
            <CollapsibleMessage forceOverflowing collapseMode="initially-expanded">
              <Text as="p">The expanded message keeps its collapse control within reach.</Text>
            </CollapsibleMessage>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <FloatingAction
              icon={Icons.ArrowBottom}
              label="Jump to Latest"
              onSelect={() => setAction('Jump to Latest')}
            />
            <IconButton aria-label="Utility" size="300" onClick={() => setAction('Utility')}>
              <Icon size="100" src={Icons.VerticalDots} />
            </IconButton>
            <IconButton aria-label="Filled utility" size="300" fill="Soft" variant="Warning">
              <Icon size="100" src={Icons.Warning} />
            </IconButton>
            {(
              [
                ['Load older messages', Icons.ArrowTop],
                ['Load newer messages', Icons.ArrowBottom],
                ['Jump to Unread', Icons.MessageUnread],
                ['Mark as Read', Icons.CheckTwice],
              ] as const
            ).map(([label, icon]) => (
              <Chip
                key={label}
                variant={label === 'Jump to Unread' ? 'Primary' : 'SurfaceVariant'}
                radii="Pill"
                aria-pressed={action === label}
                before={<Icon size="50" src={icon} />}
                onClick={() => setAction(label)}
              >
                <Text size="L400">{label}</Text>
              </Chip>
            ))}
          </div>
          <output aria-live="polite">{action}</output>
        </section>
        <section style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}>
          <Text size="H4">Attachments</Text>
          <div data-testid="attachment">
            <MFile
              outlined
              content={{
                msgtype: MsgType.File,
                body: 'a.xlsx',
                url: 'mxc://example.org/workbook',
                info: { mimetype: workbookMimeType, size: 2400 },
              }}
              renderFileContent={(_file, renderRow) =>
                renderRow(<KitButton>Download · 2.4 KB</KitButton>)
              }
            />
          </div>
          <UrlPreview data-testid="link">
            <Box className={previewCss.Body} direction="Column" gap="100" justifyContent="Center">
              <Text size="T300">Release notes</Text>
              <Text as="p" size="T200" priority="300" className={previewCss.Clamp({ lines: 2 })}>
                Changes worth sharing with the team.
              </Text>
              <Text size="B300">example.org</Text>
            </Box>
          </UrlPreview>
          <div data-testid="paste">
            <PasteAttachmentContent
              attachment={{
                id: 'paste-aabbcc',
                fileName: 'meeting-notes.txt',
                mxcUri: 'mxc://example.org/meeting',
                mimeType: 'text/plain',
                chars: 3200,
                size: 3200,
              }}
            />
          </div>
          <div data-testid="upload">
            <UploadBoard header={null}>
              <UploadBoardContent>
                <UploadCard name={archiveName} mimeType="application/zip">
                  <UploadCardProgress value={640} total={1000} label={archiveName}>
                    1.0 KB
                  </UploadCardProgress>
                </UploadCard>
                <UploadCard
                  name="a.xlsx"
                  mimeType={workbookMimeType}
                  bottom={<UploadCardError>Upload interrupted. Retry.</UploadCardError>}
                >
                  <Text as="span" size="T200" priority="300">
                    42 KB
                  </Text>
                </UploadCard>
              </UploadBoardContent>
            </UploadBoard>
          </div>
        </section>
      </div>
    </main>
  );
}
