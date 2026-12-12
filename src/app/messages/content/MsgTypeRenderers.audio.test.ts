import React from 'react';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { MsgType } from 'matrix-js-sdk';
import {
  MATRIX_AUDIO_DETAILS_PROPERTY_NAME,
  MATRIX_VOICE_MESSAGE_PROPERTY_NAME,
} from '../../matrix/types/common';
import { buildForwardContent } from '../forward/forwardContent';
import { MAudio } from './MsgTypeRenderers';

vi.mock('folds', () => {
  const Wrapper = ({ children, ...props }: { children?: React.ReactNode }) =>
    React.createElement('div', props, children);

  return {
    Box: Wrapper,
    Chip: Wrapper,
    Icon: (props: Record<string, unknown>) => React.createElement('span', props),
    Icons: {},
    Text: Wrapper,
    toRem: (value: number) => `${value}px`,
  };
});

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

vi.mock('./VoiceAudioContent', () => ({
  VoiceAudioContent: (props: Record<string, unknown>) =>
    React.createElement('div', { 'data-renderer': 'voice-audio', ...props }),
}));

vi.mock('./FileRow.css', () => ({
  FileRow: 'FileRow',
  FileTile: 'FileTile',
  FileInfo: 'FileInfo',
  FileName: 'FileName',
}));

vi.mock('./FileHeader', () => ({
  FileDownloadButton: () => React.createElement('button', { 'aria-label': 'Download file' }),
}));

vi.mock('../Time', () => ({
  Time: () => null,
}));

vi.mock('../layout/layout', () => ({
  MessageTextBody: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../../preferences/useSetting', () => ({
  useSetting: () => [false],
}));

vi.mock('../../preferences/settings', () => ({
  settingsAtom: {},
}));

describe('MAudio voice branch', () => {
  it('renders compact VoiceAudioContent for voice m.audio', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MAudio, {
          content: {
            msgtype: MsgType.Audio,
            body: 'voice.ogg',
            url: 'mxc://mindroom/voice',
            info: {
              mimetype: 'audio/ogg',
              duration: 5000,
            },
            [MATRIX_VOICE_MESSAGE_PROPERTY_NAME]: {},
            [MATRIX_AUDIO_DETAILS_PROPERTY_NAME]: {
              duration: 5000,
              waveform: [0, 512, 1024],
            },
          },
          renderAsFile: () => React.createElement('div', { 'data-renderer': 'file' }),
        })
      );
    });

    const rendered = JSON.stringify(renderer.toJSON());
    expect(rendered).toContain('voice-audio');
    expect(rendered).not.toContain('Download file');

    renderer.unmount();
  });

  it('renders non-voice m.audio with the canonical voice-style audio UI', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MAudio, {
          content: {
            msgtype: MsgType.Audio,
            body: 'clip.ogg',
            filename: 'clip.ogg',
            url: 'mxc://mindroom/audio',
            info: {
              mimetype: 'audio/ogg',
              duration: 5000,
            },
          },
          renderAsFile: () => React.createElement('div', { 'data-renderer': 'file' }),
        })
      );
    });

    const rendered = JSON.stringify(renderer.toJSON());
    expect(rendered).toContain('voice-audio');
    expect(rendered).toContain('clip.ogg');
    expect(rendered).not.toContain('Download file');

    renderer.unmount();
  });

  it.each([
    ['audio/ogg;codecs=opus', 'audio/ogg'],
    ['audio/webm;codecs=opus', 'audio/webm'],
  ])('keeps forwarded %s recordings in the audio player', (recordedMime, forwardedMime) => {
    const content = buildForwardContent(
      {
        kind: 'media',
        msgtype: 'm.audio',
        content: {
          body: 'voice recording',
          info: { mimetype: recordedMime, duration: 5000 },
          [MATRIX_VOICE_MESSAGE_PROPERTY_NAME]: {},
        },
      },
      { sourceEncrypted: false }
    );
    expect(content.info).toEqual({ mimetype: forwardedMime, duration: 5000 });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(MAudio, {
          content: { ...content, msgtype: MsgType.Audio, url: 'mxc://mindroom/voice' },
          renderAsFile: () => React.createElement('div', { 'data-renderer': 'file' }),
        })
      );
    });
    expect(renderer.root.findByProps({ 'data-renderer': 'voice-audio' }).props).toMatchObject({
      mimeType: forwardedMime,
    });
    expect(renderer.root.findAllByProps({ 'data-renderer': 'file' })).toHaveLength(0);
    act(() => renderer.unmount());
  });
});
