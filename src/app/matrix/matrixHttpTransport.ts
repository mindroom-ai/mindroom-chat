import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline, combineAbortSignals } from '../lib/combineAbortSignals';
import {
  cancelled,
  MatrixHttpDiscoveryError,
  MindroomServerError,
  noAnswer,
  untilAborted,
} from '../lib/mindroomRequestError';
import {
  assertDispatchAuthorized,
  type DispatchAuthority,
  DEFAULT_TIMEOUT_MS,
  isMindroomRead,
  isMindroomReadRequest,
  isMindroomReplayable,
  matrixPeerKey,
  pinnedMatrixTarget,
  responseTargetKeys,
  validateMindroomPath,
  type MindroomCarrier,
  type MindroomRequestInit,
  type MatrixHttpTargetSpec,
} from '../lib/mindroomHttp';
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
  hintedHttpDeviceId,
  withHttpPeerSlot,
  type HttpPeer,
} from './matrixHttpPeer';
import {
  correlation,
  ERROR_CODES,
  handlerMayHaveRun,
  isHttpMethod,
  MIN_TIMEOUT_MS,
  requestError,
  type HttpRequest,
} from './matrixHttpProtocol';
import { requestHeaders, validHttpPath, validQuery } from './matrixHttpFields';
import { isMatrixHttpRoute, isPinnedSecretRequestRoute } from './isMatrixHttpRoute';

const invalidRequest = () => new MindroomServerError('Invalid MindRoom Matrix HTTP request.', 400);
const timedOut = () => noAnswer('MindRoom Matrix HTTP request timed out.');

export class MatrixHttpCarrier implements MindroomCarrier {
  private readonly stop = new AbortController();

  private readonly unregister: () => void;

  private peer?: HttpPeer;

  private discovery?: Promise<HttpPeer>;

  private readonly agents = new Map<string, MatrixHttpCarrier>();

  constructor(
    private readonly mx: MatrixClient,
    private target: MatrixHttpTargetSpec
  ) {
    this.unregister = onClientClose(mx, () => this.stop.abort());
  }

  get hasPeer() {
    return this.peer !== undefined;
  }

  update(target: MatrixHttpTargetSpec) {
    if (this.peer && this.hintChanged(this.target, target, this.peer)) this.peer = undefined;
    this.target = target;
    for (const [agentUserId, carrier] of this.agents) {
      carrier.update({
        scope: 'agent',
        roomId: target.roomId,
        agentUserId,
        hintedDeviceId: hintedHttpDeviceId(target, agentUserId),
      });
    }
  }

  private hintChanged(
    previous: MatrixHttpTargetSpec,
    next: MatrixHttpTargetSpec,
    { runtime }: HttpPeer
  ) {
    const hint = hintedHttpDeviceId(next, runtime.userId);
    return (
      hint !== undefined &&
      hint !== runtime.deviceId &&
      hint !== hintedHttpDeviceId(previous, runtime.userId)
    );
  }

  private async hello(signal: AbortSignal, background?: boolean): Promise<HttpPeer> {
    signal.throwIfAborted();
    if (this.peer) return this.peer;
    const target = this.target;
    if (background && !this.discovery) {
      // A foreground read must not join discovery that's queued on the sidebar's budget.
      const peer = await discoverHttpPeer(this.mx, target, signal, () => this.peer);
      if (!this.hintChanged(target, this.target, peer)) this.peer ??= peer;
      return this.peer ?? peer;
    }
    this.discovery ??= discoverHttpPeer(this.mx, target, this.stop.signal)
      .then((peer) => {
        if (!this.hintChanged(target, this.target, peer)) this.peer = peer;
        return peer;
      })
      .finally(() => {
        this.discovery = undefined;
      });
    return untilAborted(this.discovery, signal);
  }

  async discover(caller?: AbortSignal, background?: boolean): Promise<void> {
    const { signal, cleanup } = combineAbortSignals(this.stop.signal, caller);
    try {
      await this.hello(signal, background);
    } finally {
      cleanup();
    }
  }

  private pinnedAgent(key: string): MatrixHttpCarrier {
    const pin = pinnedMatrixTarget(key);
    if (!pin || pin.roomId !== this.target.roomId) throw cannotReachPeer();
    if (this.target.scope === 'agent') {
      if (this.target.agentUserId !== pin.agentUserId) throw cannotReachPeer();
      return this;
    }
    let carrier = this.agents.get(pin.agentUserId);
    if (!carrier) {
      carrier = new MatrixHttpCarrier(this.mx, {
        ...pin,
        hintedDeviceId: hintedHttpDeviceId(this.target, pin.agentUserId),
      });
      // The room hello already authenticated this agent. Subsequent elections on this
      // route may change devices, but must stay on the agent that owns the resource.
      if (this.peer?.runtime.userId === pin.agentUserId) carrier.peer = this.peer;
      this.agents.set(pin.agentUserId, carrier);
    }
    return carrier;
  }

  private forget(peer: HttpPeer) {
    if (this.peer === peer) this.peer = undefined;
  }

  async send(
    input: string,
    init: MindroomRequestInit = {},
    authorize?: DispatchAuthority
  ): Promise<Response> {
    assertDispatchAuthorized(authorize);
    const startedAt = Date.now();
    const { path, query } = validateMindroomPath(input);
    const method = (init.method ?? 'GET').toUpperCase();
    if (this.stop.signal.aborted || init.signal?.aborted) throw cancelled();
    if (init.integrity) throw invalidRequest();
    if (init.targetKey) {
      const agent = this.pinnedAgent(init.targetKey);
      if (agent !== this) return agent.send(input, init, authorize);
    }
    const target = this.target;
    const { pinned } = target;
    if (!isHttpMethod(method) || !validHttpPath(path) || !validQuery(query))
      throw pinned ? cannotReachPeer() : invalidRequest();
    const eligible = pinned
      ? !query &&
        path.startsWith(`/api/rooms/${encodeURIComponent(target.roomId)}/`) &&
        isPinnedSecretRequestRoute(path, method)
      : isMatrixHttpRoute(path, method);
    if (!eligible) return new Response(null, { status: 404 });
    if (isMindroomRead(method) && init.body != null) throw invalidRequest();
    const read = !pinned && isMindroomReadRequest(init);
    const mutation = !!pinned || !isMindroomReplayable(init);
    const requested = Number.isFinite(init.timeoutMs) ? Math.trunc(init.timeoutMs!) : undefined;
    const remaining = () => {
      // Reads get a fresh exchange timeout after discovery, which may be paced.
      if (read || requested === undefined) return undefined;
      const ms = requested - (Date.now() - startedAt);
      if (ms <= 0) throw timedOut();
      return ms;
    };
    const { signal, cleanup } = combineAbortSignals(this.stop.signal, init.signal);
    try {
      for (let attempt = 0; ; attempt += 1) {
        const helloMs = remaining();
        const helloDeadline = helloMs === undefined ? undefined : abortDeadline(helloMs, signal);
        let peer: HttpPeer;
        try {
          peer = pinned
            ? await discoverHttpPeer(this.mx, target, helloDeadline?.signal ?? signal)
            : await this.hello(helloDeadline?.signal ?? signal, init.background);
          helloDeadline?.signal.throwIfAborted();
        } catch (error) {
          if (helloDeadline && signal.aborted) throw cancelled();
          if (helloDeadline?.expired()) throw timedOut();
          throw error;
        } finally {
          helloDeadline?.stop();
        }
        const exchangeMs = remaining() ?? requested;
        try {
          return await this.exchange(
            peer,
            method,
            path,
            query,
            init,
            signal,
            mutation,
            exchangeMs,
            target,
            authorize
          );
        } catch (error) {
          if (pinned) throw error;
          // A stale peer was forgotten before the request could reach it.
          if (!attempt && error instanceof MatrixHttpDiscoveryError) continue;
          if (
            attempt ||
            mutation ||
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
    caller: AbortSignal,
    mutation: boolean,
    exchangeMs: number | undefined,
    target: MatrixHttpTargetSpec,
    authorize?: DispatchAuthority
  ) {
    const { runtime, hello, clockOffset } = peer;
    const caps = hello.capabilities;
    const { pinned } = target;
    const timeout = Math.min(
      caps.max_timeout_ms,
      Math.max(MIN_TIMEOUT_MS, exchangeMs ?? DEFAULT_TIMEOUT_MS)
    );
    const localTimeout = Math.min(timeout, exchangeMs ?? timeout);
    const deadline = abortDeadline(localTimeout, caller);
    const { signal } = deadline;
    let ambiguous = false;
    let replied = false;
    let parsed = false;
    const checkPeer = async () => {
      assertDispatchAuthorized(authorize);
      const current = await untilAborted(currentHttpPeer(this.mx, this.target, runtime), signal);
      assertDispatchAuthorized(authorize);
      if (current && (pinned ? this.target === target : !this.target.pinned)) return;
      this.forget(peer);
      throw ambiguous ? cannotReachPeer() : new MatrixHttpDiscoveryError();
    };
    try {
      return await withHttpPeerSlot(this.mx, runtime.id, signal, async () => {
        if (!pinned) await checkPeer();
        const { bytes, contentType } = await normalizeRequestBody(
          init.body,
          pinned ? caps.max_inline_bytes : Math.max(caps.max_mxc_bytes, caps.max_inline_bytes),
          signal
        );
        const headers = requestHeaders(init.headers, contentType);
        if (!headers) throw invalidRequest();
        if (init.body instanceof FormData && contentType) headers['content-type'] = contentType;
        const now = Date.now() + clockOffset;
        const envelope: HttpRequest = {
          ...correlation(),
          method,
          path,
          ...(!pinned && { query }),
          headers,
          epoch: hello.epoch,
          expires_at_ms: now + timeout,
          timeout_ms: timeout,
        };
        if (pinned && envelopeBytes(envelope) > caps.max_envelope_json_bytes) throw bodyTooLarge();
        if (requestError(envelope, caps, now)) throw pinned ? cannotReachPeer() : invalidRequest();
        if (bytes.length) {
          if (bytes.length <= caps.max_inline_bytes) envelope.body_b64 = encodeBase64(bytes);
          if (!envelope.body_b64 || envelopeBytes(envelope) > caps.max_envelope_json_bytes) {
            delete envelope.body_b64;
            if (pinned || !caps.mxc) throw bodyTooLarge();
            assertDispatchAuthorized(authorize);
            envelope.body_mxc = await uploadEncryptedHttpBody(
              this.mx,
              bytes,
              caps.max_mxc_bytes,
              signal,
              authorize
            );
            if (envelopeBytes(envelope) > caps.max_envelope_json_bytes) throw bodyTooLarge();
          }
        }
        // Normalizing the body may have yielded while the pin or membership changed.
        if (pinned) await checkPeer();
        const response = await dispatchHttpRequest(
          this.mx,
          peer,
          envelope,
          signal,
          checkPeer,
          (sent) => {
            ambiguous = sent;
          },
          !!pinned,
          pinned?.beforeDispatch
        );
        replied = true;
        // Match the authenticated reply to the peer as it is now, not just its old Olm session.
        await checkPeer();
        if (response.error) {
          const { code, message } = response.error;
          if (code === 'epoch_mismatch') this.forget(peer);
          parsed = true;
          throw new MindroomServerError(message, ERROR_CODES[code][0], response.error, {
            outcomeUnknown: mutation && handlerMayHaveRun(code),
          });
        }
        if (pinned && response.media) throw cannotReachPeer();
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
      if (ambiguous && !replied) this.forget(peer);
      if (caller.aborted) throw cancelled(mutation && ambiguous);
      if (parsed) throw error;
      if (mutation && ambiguous)
        throw new MindroomServerError(
          'MindRoom did not confirm the mutation outcome.',
          0,
          undefined,
          { outcomeUnknown: true }
        );
      if (signal.aborted) throw timedOut();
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
    this.agents.forEach((carrier) => carrier.dispose());
    this.agents.clear();
    this.peer = undefined;
  }
}
