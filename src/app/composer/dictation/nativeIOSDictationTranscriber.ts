import { NativeIOSAudioError, transcribeNativeIOSAudio } from '../../native/nativeAudio';
import type { DictationTranscriber } from './dictationSession';

export const NATIVE_IOS_DICTATION_ORIGIN = 'native-ios://speech-analyzer';

export class DictationTranscriberError extends Error {
  readonly retryable: boolean;
  readonly code?: string;

  constructor(message: string, { retryable, code }: { retryable: boolean; code?: string }) {
    super(message);
    this.name = 'DictationTranscriberError';
    this.retryable = retryable;
    this.code = code;
  }
}

export const createNativeIOSDictationTranscriber = (locale?: string): DictationTranscriber => ({
  refine: false,
  transcribe: async (wav, _opts, signal) => {
    try {
      return await transcribeNativeIOSAudio(wav, { locale, signal });
    } catch (error) {
      if (error instanceof NativeIOSAudioError) {
        throw new DictationTranscriberError(error.message, {
          retryable: error.retryable,
          code: error.code,
        });
      }
      throw error;
    }
  },
});
