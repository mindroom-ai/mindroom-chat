import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline, combineAbortSignals } from '../lib/combineAbortSignals';
import { cancelled, MindroomServerError, untilAborted } from '../lib/mindroomRequestError';
import type {
  MindroomCarrier,
  MindroomRequestInit,
  MatrixHttpTargetSpec,
} from '../lib/mindroomHttp';
import { matrixPeerKey, responseTargetKeys, validateMindroomPath } from '../lib/mindroomHttp';
import { isRecord } from '../lib/isRecord';
import { onClientClose } from './client/closeClient';
import { encodeBase64, envelopeBytes } from './matrixHttpEncoding';
import {
  bodyTooLarge,
  downloadEncryptedHttpBody,
  normalizeRequestBody,
  uploadEncryptedHttpBody,
} from './matrixHttpMedia';
import {
  cannotReachPeer,
  dispatchHttpRequest,
  currentHttpPeer,
  discoverHttpPeer,
  waitForBackgroundHello,
  withHttpPeerSlot,
  type HttpPeer,
} from './matrixHttpPeer';
import {
  correlation,
  DEFAULT_TIMEOUT_MS,
  ERROR_CODES,
  isHttpMethod,
  isReadMethod,
  MIN_TIMEOUT_MS,
  requestError,
  type HttpRequest,
} from './matrixHttpProtocol';
import { isMatrixHttpRoute, requestHeaders, validHttpPath, validQuery } from './matrixHttpFields';

const invalidRequest = () => new MindroomServerError('Invalid MindRoom Matrix HTTP request.', 400);

export class MatrixHttpCarrier implements MindroomCarrier {
  readonly kind = 'matrix';

  private readonly stop = new AbortController();

  private readonly unregister: () => void;

  private peer?: HttpPeer;

  private discovery?: Promise<HttpPeer>;

  constructor(
    private readonly mx: MatrixClient,
    private target: MatrixHttpTargetSpec
  ) {
    this.unregister = onClientClose(mx, () => this.stop.abort());
  }

  get mxcSidecar() {
    return this.peer?.hello.capabilities.mxc ?? false;
  }

  update(target: MatrixHttpTargetSpec) {
    this.target = target;
  }

  private async hello(signal: AbortSignal, background?: boolean): Promise<HttpPeer> {
    if (background && !this.peer && !this.discovery) await waitForBackgroundHello(this.mx, signal);
    signal.throwIfAborted();
    if (this.peer) return this.peer;
    this.discovery ??= discoverHttpPeer(this.mx, this.target, this.stop.signal, background)
      .then((peer) => {
        this.peer = peer;
        return peer;
      })
      .finally(() => {
        this.discovery = undefined;
      });
    return untilAborted(this.discovery, signal);
  }

  private forget(peer: HttpPeer) {
    if (this.peer === peer) this.peer = undefined;
  }

  async send(input: string, init: MindroomRequestInit = {}): Promise<Response> {
    const { path, query } = validateMindroomPath(input);
    const method = (init.method ?? 'GET').toUpperCase();
    if (this.stop.signal.aborted || init.signal?.aborted) throw cancelled();
    if (!isHttpMethod(method) || !validHttpPath(path) || !validQuery(query)) throw invalidRequest();
    if (!isMatrixHttpRoute(path) || (path === '/api/plugins' && method !== 'GET'))
      return new Response(null, { status: 404 });
    if (isReadMethod(method) && init.body != null) throw invalidRequest();
    const { signal, cleanup } = combineAbortSignals(
      this.stop.signal,
      ...(init.signal ? [init.signal] : [])
    );
    try {
      for (let attempt = 0; ; attempt += 1) {
        const peer = await this.hello(signal, init.background);
        try {
          return await this.exchange(peer, method, path, query, init, signal);
        } catch (error) {
          if (
            attempt ||
            !isReadMethod(method) ||
            !(error instanceof MindroomServerError) ||
            !isRecord(error.body) ||
            error.body.code !== 'epoch_mismatch'
          )
            throw error;
        }
      }
    } finally {
      cleanup();
    }
  }

  private async exchange(
    peer: HttpPeer,
    method: string,
    path: string,
    query: string,
    init: MindroomRequestInit,
    caller: AbortSignal
  ) {
    const { runtime, hello, clockOffset } = peer;
    const caps = hello.capabilities;
    const timeout = Math.min(
      caps.max_timeout_ms,
      Math.max(
        MIN_TIMEOUT_MS,
        Number.isFinite(init.timeoutMs) ? Math.trunc(init.timeoutMs!) : DEFAULT_TIMEOUT_MS
      )
    );
    const deadline = abortDeadline(timeout, caller);
    const { signal } = deadline;
    const mutation = !isReadMethod(method);
    let ambiguous = false;
    let parsed = false;
    const checkPeer = async () => {
      if (await untilAborted(currentHttpPeer(this.mx, this.target, runtime), signal)) return;
      this.forget(peer);
      throw cannotReachPeer();
    };
    try {
      return await withHttpPeerSlot(this.mx, runtime.id, signal, async () => {
        await checkPeer();
        const { bytes, contentType } = await normalizeRequestBody(
          init.body,
          Math.max(caps.max_mxc_bytes, caps.max_inline_bytes),
          signal
        );
        const headers = requestHeaders(init.headers, contentType);
        if (headers && init.body instanceof FormData && contentType)
          headers['content-type'] = contentType;
        if (!headers) throw invalidRequest();
        const now = Date.now() + clockOffset;
        const envelope: HttpRequest = {
          ...correlation(),
          method,
          path,
          query,
          headers,
          epoch: hello.epoch,
          expires_at_ms: now + timeout,
          timeout_ms: timeout,
        };
        if (requestError(envelope, caps, now)) throw invalidRequest();
        if (bytes.length) {
          if (bytes.length <= caps.max_inline_bytes) envelope.body_b64 = encodeBase64(bytes);
          if (!envelope.body_b64 || envelopeBytes(envelope) > caps.max_envelope_json_bytes) {
            delete envelope.body_b64;
            if (!caps.mxc) throw bodyTooLarge();
            envelope.body_mxc = await uploadEncryptedHttpBody(
              this.mx,
              bytes,
              caps.max_mxc_bytes,
              signal
            );
            if (envelopeBytes(envelope) > caps.max_envelope_json_bytes) throw bodyTooLarge();
          }
        }
        const response = await dispatchHttpRequest(
          this.mx,
          peer,
          envelope,
          signal,
          checkPeer,
          (sent) => {
            ambiguous = sent;
          }
        );
        // Match the authenticated reply to the peer as it is now, not just its old Olm session.
        await checkPeer();
        if (response.error) {
          const { code, message } = response.error;
          if (code === 'epoch_mismatch') this.forget(peer);
          parsed = true;
          throw new MindroomServerError(message, ERROR_CODES[code][0], response.error, {
            outcomeUnknown:
              mutation &&
              ['timeout', 'body_too_large', 'mxc_upload_failed', 'internal_error'].includes(code),
          });
        }
        const body = response.media
          ? await downloadEncryptedHttpBody(this.mx, response.media, caps.max_mxc_bytes, signal)
          : response.bytes;
        const reply = new Response(body ?? null, {
          status: response.status,
          headers: response.headers,
        });
        responseTargetKeys.set(reply, matrixPeerKey(this.target.roomId, runtime.userId));
        return reply;
      });
    } catch (error) {
      if (caller.aborted) throw cancelled(mutation && ambiguous);
      if (parsed) throw error;
      if (mutation && ambiguous)
        throw new MindroomServerError(
          'MindRoom did not confirm the mutation outcome.',
          0,
          undefined,
          { outcomeUnknown: true }
        );
      if (signal.aborted)
        throw new MindroomServerError('MindRoom Matrix HTTP request timed out.', 0);
      throw error;
    } finally {
      deadline.stop();
    }
  }

  sendNow(path: string, init: MindroomRequestInit): Promise<void> {
    return this.send(path, { ...init, timeoutMs: 2000 }).then(
      () => undefined,
      () => undefined
    );
  }

  dispose(): void {
    this.stop.abort();
    this.unregister();
    this.peer = undefined;
  }
}
