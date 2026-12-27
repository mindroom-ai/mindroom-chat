import type { Writable } from 'node:stream';
import { meetingMicRequest } from './meetingCaptureWire';
import type { MeetingMicDocument, PrepareMeetingMic } from './meetingChromiumMic';

type Active = {
  generation: string;
  document: MeetingMicDocument;
  phase: 'preparing' | 'bound' | 'open';
};

// The helper owns generations and the Stop cutoff. This transports only the current document's PCM.
export class MeetingMicTransport {
  private active?: Active;
  private lastGeneration?: string;

  constructor(private readonly prepare?: PrepareMeetingMic) {}

  revoke(): void {
    const active = this.active;
    this.active = undefined;
    active?.document.close();
  }

  receive(
    frame: Record<string, unknown>,
    allowed: () => boolean,
    write: (command: object) => boolean,
    pcm?: Writable
  ): void {
    const { type, generation } = frame;
    if (type === 'mic-revoke') {
      if (this.active?.generation === generation) this.revoke();
      if (typeof generation === 'string')
        write({ type: 'mic-closed', sessionId: frame.sessionId, generation });
    } else if (type === 'mic-open' && allowed()) {
      const active = this.active;
      if (active && active.generation === generation && active.phase === 'bound') {
        active.phase = 'open';
        active.document.open();
      }
    } else if (type === 'mic-prepare' && allowed() && this.prepare && pcm?.writable) {
      const request = meetingMicRequest(frame);
      if (!request || request.generation === this.lastGeneration) return;
      this.lastGeneration = request.generation;
      this.revoke();
      const command = (type: string) => write({ type, sessionId: request.sessionId, generation });
      const uuid = Buffer.from(request.generation.replaceAll('-', ''), 'hex');
      try {
        const active: Active = {
          generation: request.generation,
          phase: 'preparing',
          document: this.prepare(request, (event) => {
            if (this.active !== active) return;
            if (event.type === 'failed') {
              this.revoke();
              command('mic-failed');
            } else if (event.type === 'bound' && allowed() && active.phase === 'preparing') {
              active.phase = 'bound';
              command('mic-bound');
            } else if (
              event.type === 'frame' &&
              active.phase === 'open' &&
              pcm.writable &&
              !pcm.writableNeedDrain
            ) {
              // Drop while backpressured. Capture time makes the next admitted record a discontinuity.
              const { samples, rate, hostTime } = event.frame;
              const packet = Buffer.allocUnsafe(32 + samples.byteLength);
              uuid.copy(packet);
              packet.writeDoubleLE(hostTime, 16);
              packet.writeUInt32LE(rate, 24);
              packet.writeUInt32LE(samples.length, 28);
              Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).copy(packet, 32);
              pcm.write(packet);
            }
          }),
        };
        this.active = active;
      } catch {
        command('mic-failed');
      }
    }
  }
}
