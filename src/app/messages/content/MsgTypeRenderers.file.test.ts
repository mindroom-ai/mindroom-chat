import React from 'react';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { MsgType } from 'matrix-js-sdk';
import { MAudio, MFile, MImage, MVideo } from './MsgTypeRenderers';
import { MAX_HEIC_BYTES } from './imageOriginal';
import { FileContent } from './FileContent';
import { FileDownloadButton } from './FileHeader';
import { CompactFileCard, FileCard, FileIdentity, FileRow, FileRowOutlined } from './FileRow.css';

vi.mock('./FallbackContent', () => ({
  MessageBadEncryptedContent: () => null,
  MessageBrokenContent: () => null,
  MessageDeletedContent: () => null,
  MessageEditedContent: () => null,
  MessageUnsupportedContent: () => null,
}));
vi.mock('./BrokenContent', () => ({
  BrokenContent: () => React.createElement('div', { 'data-renderer': 'broken' }),
}));

// Renders the file name as text, as the real player does.
vi.mock('./VoiceAudioContent', () => ({
  VoiceAudioContent: ({ filename }: { filename: string }) =>
    React.createElement('div', null, filename),
}));

vi.mock('../../ui/glass/GlassPrimitives', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ui/glass/GlassPrimitives')>()),
  Modal: () => null,
}));
vi.mock('../layout/layout', () => ({ MessageTextBody: () => null }));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => ({}) }));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

describe('file renderers', () => {
  it('render events whose file name or MIME type is not a string', () => {
    // Event content is arbitrary JSON from the sender.
    const fields = { body: 5, filename: { name: 'x' }, url: 'mxc://example.org/file' };
    const renderText = (element: React.ReactElement) => {
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(element);
      });
      const text = JSON.stringify(renderer.toJSON());
      renderer.unmount();
      return text;
    };

    const file = renderText(
      React.createElement(MFile, {
        content: { ...fields, msgtype: MsgType.File, info: { mimetype: 5 } },
        renderFileContent: ({ mimeType }, renderRow) =>
          renderRow(React.createElement(FileContent, { mimeType })),
      })
    );
    expect(file).toContain('Unnamed File');
    expect(file).toContain('"File"');

    const video = renderText(
      React.createElement(MVideo, {
        content: { ...fields, msgtype: MsgType.Video, info: { mimetype: 'video/mp4' } },
        renderAsFile: () => null,
        renderVideoContent: () => null,
      })
    );
    expect(video).toContain('Video');

    const audio = renderText(
      React.createElement(MAudio, {
        content: { ...fields, msgtype: MsgType.Audio, info: { mimetype: 'audio/ogg' } },
        renderAsFile: () => null,
      })
    );
    expect(audio).toContain('Audio');
  });
});

describe('MFile', () => {
  it.each([
    ['telemetry.csv', { compact: true }, [FileCard, CompactFileCard]],
    ['archive.zip', { compact: true }, [FileCard, CompactFileCard]],
    ['telemetry.csv', { compact: true, outlined: true }, [FileCard, FileRowOutlined]],
    ['archive.zip', { compact: true, withinFileGroup: true }, [FileRow]],
    ['archive.zip', { compact: false }, [FileCard]],
  ])('applies the right card classes to %s with %o', (body, layout, classes) => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MFile, {
          content: { msgtype: MsgType.File, body, url: 'mxc://example.org/file' },
          renderFileContent: (_, renderRow) => renderRow(null),
          ...layout,
        })
      );
    });
    const [wrapper] = renderer.root.findByType(MFile).findAllByType('div');
    expect(wrapper?.props.className).toBe(classes.join(' '));
    act(() => renderer.unmount());
  });

  it('shows the file metadata and its actions in one row without a drawer', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MFile, {
          content: {
            msgtype: MsgType.File,
            body: 'release-notes.txt',
            url: 'mxc://example.org/notes',
            info: { mimetype: 'text/plain', size: 2400 },
          },
          renderFileContent: ({ body, mimeType, url, encInfo, size }, renderRow) => {
            expect(size).toBe(2400);
            return renderRow(
              React.createElement(
                FileContent,
                { mimeType },
                React.createElement(FileDownloadButton, { filename: body, url, mimeType, encInfo })
              )
            );
          },
        })
      );
    });
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain('release-notes.txt');
    expect(text).toContain('Text file · 2.4 KB');
    expect(text).toContain('"data-file-kind":"document"');
    const identity = renderer.root.findByProps({ className: FileIdentity });
    expect(identity.findAllByType('button')).toHaveLength(0);
    expect(
      renderer.root.findAllByType('button').map((button) => button.props['aria-label'])
    ).toEqual(['Download release-notes.txt']);
    renderer.unmount();
  });

  it('keeps the full searchable name while giving the compound suffix its own space', () => {
    const body = 'ridgeline-survey-with-a-very-long-name.json.zip';
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MFile, {
          content: { msgtype: MsgType.File, body, url: 'mxc://example.org/export' },
          withinFileGroup: true,
          renderFileContent: (_, renderRow) => renderRow(null),
        })
      );
    });
    const name = renderer.root.find(
      (node) => node.props['data-find-searchable'] === 'body' && node.type === 'bdi'
    );
    expect(renderer.root.findAllByProps({ className: FileCard })).toHaveLength(0);
    expect(name.props.title).toBe(body);
    expect(name.findAllByType('span').map((part) => part.children.join(''))).toEqual([
      'ridgeline-survey-with-a-very-long-name',
      '.json.zip',
    ]);
    act(() => renderer.unmount());
  });

  it.each([
    ['quarterly-report.htm', 'application/octet-stream', 'generic', 'HTML document'],
    ['guide.md', 'text/html', 'document', 'Text file'],
    ['metrics.csv', 'text/csv', 'sheet', 'CSV'],
    ['metrics.tsv', 'application/octet-stream', 'sheet', 'TSV'],
    ['config.json', 'application/json', 'document', 'JSON'],
    ['config.jsonc', 'application/json', 'document', 'Text file'],
    ['events.jsonl', 'application/json', 'document', 'JSONL'],
    ['notes.md', 'text/plain', 'document', 'Markdown'],
    ['quarterly-report.pdf', 'application/pdf', 'pdf', 'PDF document'],
    ['quarterly-report.html', 'application/pdf', 'pdf', 'File'],
    ['report.pdf', 'application/zip', 'archive', 'File'],
    ['report.rar', 'application/zip', 'archive', 'File'],
    ['report.ZIP', 'Application/ZIP; charset=binary', 'archive', 'ZIP'],
    [
      'report.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'sheet',
      'XLSX',
    ],
    [
      'report',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'sheet',
      'XLSX',
    ],
  ])('keeps the %s type label consistent with %s', (body, mimetype, kind, label) => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MFile, {
          content: {
            msgtype: MsgType.File,
            body,
            url: 'mxc://example.org/report',
            info: { mimetype, size: 2400 },
          },
          renderFileContent: ({ mimeType }, renderRow) => {
            expect(mimeType).toBe(mimetype);
            return renderRow(null);
          },
        })
      );
    });
    const row = JSON.stringify(renderer.toJSON());
    expect(row).toContain(`"data-file-kind":"${kind}"`);
    expect(row).toContain(`"${label} · 2.4 KB"`);
    act(() => renderer.unmount());
  });

  it('shows a file name with its direction controls as code points and passes the name on as it is', () => {
    const fileName = 'invoice\u202efdp.exe';
    const passedOn: string[] = [];
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MFile, {
          content: {
            msgtype: MsgType.File,
            body: fileName,
            url: 'mxc://example.org/invoice',
            info: { mimetype: 'application/octet-stream', size: 2400 },
          },
          renderFileContent: ({ body }, renderRow) => {
            passedOn.push(body);
            return renderRow(null);
          },
        })
      );
    });
    const name = renderer.root.findByType('bdi');
    expect(name.props.title).toBe('invoice<U+202E>fdp.exe');
    expect(JSON.stringify(renderer.toJSON())).toContain('invoice<U+202E>fdp.exe');
    expect(JSON.stringify(renderer.toJSON())).not.toMatch(/\u202e/);
    // Saving and opening keep the name the sender gave.
    expect(passedOn).toEqual([fileName]);
    renderer.unmount();
  });
});

describe('MImage', () => {
  it.each([
    ['image/svg+xml', undefined, 'file'],
    ['image/png', undefined, 'image'],
    ['image/heic', undefined, 'image'],
    ['image/heif', undefined, 'image'],
    ['image/heic', MAX_HEIC_BYTES + 1, 'file'],
  ])('renders %s (size %s) as %s content', (mimetype, size, renderedAs) => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MImage, {
          content: {
            msgtype: MsgType.Image,
            body: 'diagram',
            url: 'mxc://example.org/diagram',
            info: size === undefined ? { mimetype } : { mimetype, size },
          },
          renderAsFile: () => React.createElement('div', { 'data-renderer': 'file' }),
          renderImageContent: () => React.createElement('div', { 'data-renderer': 'image' }),
        })
      );
    });

    expect(JSON.stringify(renderer.toJSON())).toContain(`"data-renderer":"${renderedAs}"`);

    act(() => renderer.unmount());
  });

  it.each([false, true])('renders the file fallback (keep viewer: %s)', (keepViewerOnFallback) => {
    let fallback: (() => void) | undefined;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MImage, {
          content: {
            msgtype: MsgType.Image,
            body: 'photo.heic',
            url: 'mxc://example.org/photo',
            info: { mimetype: 'image/heic' },
          },
          renderAsFile: () => React.createElement('div', { 'data-renderer': 'file' }),
          keepViewerOnFallback,
          renderImageContent: ({ onFallbackToFile, fallback: file }) => {
            fallback = onFallbackToFile;
            return React.createElement('div', { 'data-renderer': 'image' }, file);
          },
        })
      );
    });
    expect(JSON.stringify(renderer.toJSON())).toContain(`"data-renderer":"image"`);
    act(() => fallback?.());
    expect(JSON.stringify(renderer.toJSON())).toContain(`"data-renderer":"file"`);
    expect(renderer.root.findAllByProps({ 'data-renderer': 'image' })).toHaveLength(
      keepViewerOnFallback ? 1 : 0
    );
    act(() => renderer.unmount());
  });
});
