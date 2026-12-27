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
import { abortableDelay } from '../lib/waitForScheduledWork';
import { isClientDeactivated, onClientClose } from './client/closeClient';
import { encodeBase64, envelopeBytes } from './matrixHttpEncoding';
import {
  bodyTooLarge,
  downloadEncryptedHttpBody,
  normalizeRequestBody,
  uploadEncryptedHttpBody,
} from './matrixHttpMedia';
import {
  cannotReachPeer,
  cancelHttpRequest,
  dispatchHttpRequest,
  currentHttpPeer,
  discoverHttpPeer,
  forgetVerifiedHttpPeer,
  hintedHttpDeviceId,
  refuseHttpEpoch,
  refusedHttpEpochs,
  reusableHttpPeer,
  verifiedHttpPeers,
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

  private readonly rejected = new WeakSet<HttpPeer>();

  private readonly agents = new Map<string, MatrixHttpCarrier>();

  constructor(
    private readonly mx: MatrixClient,
    private target: MatrixHttpTargetSpec
  ) {
    this.unregister = onClientClose(mx, () => this.stop.abort());
  }

  get hasPeer() {
    if (this.cachedPeer) return true;
    // An exact-agent read can also warm this room, without warming unrelated carriers.
    for (const agent of this.agents.values()) if (agent.cachedPeer) return true;
    return false;
  }

  private get cachedPeer() {
    const peer = this.peer;
    if (!peer || refusedHttpEpochs(this.mx).has(peer.hello.epoch)) return undefined;
    return this.target.pinned || verifiedHttpPeers.get(this.mx)?.get(peer.runtime.id) === peer
      ? peer
      : undefined;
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
    const cached = this.cachedPeer;
    if (cached) return cached;
    const lookup = async () => {
      const target = this.target;
      const peer =
        this.cachedPeer ?? (await reusableHttpPeer(this.mx, target, signal, this.rejected));
      return this.cachedPeer ?? (target === this.target ? peer : undefined);
    };
    if (!this.target.pinned && !this.discovery) {
      const reusable = await lookup();
      if (reusable) {
        this.peer = reusable;
        return reusable;
      }
    }
    const target = this.target;
    if (background && !this.discovery) {
      // A foreground read must not join discovery that's queued on the sidebar's budget.
      const peer = await discoverHttpPeer(this.mx, target, signal, lookup);
      if (!this.hintChanged(target, this.target, peer)) this.peer = this.cachedPeer ?? peer;
      return this.cachedPeer ?? peer;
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
      const peer = this.cachedPeer;
      if (peer?.runtime.userId === pin.agentUserId) carrier.peer = peer;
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
    if (!isHttpMethod(method) || !validHttpPath(path) || !validQuery(query)) throw invalidRequest();
    const { pinned } = this.target;
    const eligible = pinned
      ? isPinnedSecretRequestRoute(input, method)
      : isMatrixHttpRoute(path, method);
    if (!eligible) return new Response(null, { status: 404 });
    if (isMindroomRead(method) && init.body != null) throw invalidRequest();
    const read = isMindroomReadRequest(init);
    const mutation = !!pinned || !isMindroomReplayable(init);
    const requested = Number.isFinite(init.timeoutMs) ? Math.trunc(init.timeoutMs!) : undefined;
    const budget = requested ?? DEFAULT_TIMEOUT_MS;
    const budgetLeft = () => budget - (Date.now() - startedAt);
    let admissionResends = 0;
    let refreshedPeer = false;
    const remaining = () => {
      // Paced discovery does not spend the initial read's exchange timeout.
      if (!admissionResends && (read || requested === undefined)) return undefined;
      const ms = budgetLeft();
      if (ms <= 0) throw timedOut();
      return ms;
    };
    const { signal, cleanup } = combineAbortSignals(this.stop.signal, init.signal);
    try {
      for (;;) {
        const helloMs = remaining();
        const helloDeadline = helloMs === undefined ? undefined : abortDeadline(helloMs, signal);
        let peer: HttpPeer;
        try {
          peer = await this.hello(helloDeadline?.signal ?? signal, init.background);
          helloDeadline?.signal.throwIfAborted();
        } catch (error) {
          if (helloDeadline && signal.aborted) throw cancelled();
          if (helloDeadline?.expired()) throw timedOut();
          throw error;
        } finally {
          helloDeadline?.stop();
        }
        const exchangeMs = remaining() ?? budget;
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
            authorize
          );
        } catch (error) {
          const body =
            error instanceof MindroomServerError && isRecord(error.body) ? error.body : undefined;
          if (
            !refreshedPeer &&
            (error instanceof MatrixHttpDiscoveryError ||
              (!mutation && body?.code === 'epoch_mismatch'))
          ) {
            refreshedPeer = true;
            continue;
          }
          const delay = body?.retry_after_ms;
          if (
            pinned ||
            (body?.code !== 'overloaded' && body?.code !== 'rate_limited') ||
            typeof delay !== 'number' ||
            admissionResends >= 3 ||
            delay >= budgetLeft()
          )
            throw error;
          await abortableDelay(delay, signal);
          if (signal.aborted) throw cancelled();
          if (isClientDeactivated(this.mx)) throw error;
          admissionResends += 1;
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
    exchangeMs: number,
    authorize?: DispatchAuthority
  ) {
    const { runtime, hello, clockOffset } = peer;
    const caps = hello.capabilities;
    const { pinned } = this.target;
    const localTimeout = Math.min(caps.max_timeout_ms, exchangeMs);
    const wireLimit = Math.max(MIN_TIMEOUT_MS, localTimeout);
    const expiresAt = Date.now() + localTimeout;
    const request = correlation();
    const deadline = abortDeadline(localTimeout, caller);
    const { signal } = deadline;
    let ambiguous = false;
    let replied = false;
    let parsed = false;
    const checkPeer = async () => {
      assertDispatchAuthorized(authorize);
      const current = await untilAborted(
        currentHttpPeer(this.mx, this.target, runtime, () => forgetVerifiedHttpPeer(this.mx, peer)),
        signal
      );
      assertDispatchAuthorized(authorize);
      if (current && (replied || !refusedHttpEpochs(this.mx).has(hello.epoch))) return;
      this.forget(peer);
      throw ambiguous ? cannotReachPeer() : new MatrixHttpDiscoveryError();
    };
    try {
      // Ordinary traffic shares the server's per-user budget across its bots and rooms.
      const queueId = pinned ? `pinned:${runtime.id}` : hello.epoch;
      const run = async () => {
        await checkPeer();
        const { bytes, contentType } = await normalizeRequestBody(
          init.body,
          Math.max(caps.max_mxc_bytes, caps.max_inline_bytes),
          signal
        );
        const headers = requestHeaders(init.headers, contentType);
        if (!headers) throw invalidRequest();
        if (init.body instanceof FormData && contentType) headers['content-type'] = contentType;
        const envelope: HttpRequest = {
          ...request,
          method,
          path,
          query,
          headers,
          epoch: hello.epoch,
          expires_at_ms: expiresAt + clockOffset,
          timeout_ms: wireLimit, // Reserve enough space for the final timeout.
        };
        if (requestError(envelope, caps, Date.now() + clockOffset)) throw invalidRequest();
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
          }
        }
        const left = expiresAt - Date.now();
        if (left <= 0) throw timedOut();
        envelope.timeout_ms = Math.min(wireLimit, Math.max(MIN_TIMEOUT_MS, left));
        if (envelope.body_mxc && envelopeBytes(envelope) > caps.max_envelope_json_bytes)
          throw bodyTooLarge();
        const response = await dispatchHttpRequest(
          this.mx,
          peer,
          envelope,
          signal,
          checkPeer,
          (sent) => {
            ambiguous = sent;
          },
          () => {
            replied = true;
          },
          pinned
        );
        // Match the authenticated reply to the peer as it is now, not just its old Olm session.
        await checkPeer();
        if (response.error) {
          const { code, message } = response.error;
          if (code === 'epoch_mismatch') refuseHttpEpoch(this.mx, hello.epoch, !!pinned);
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
      };
      return await withHttpPeerSlot(
        this.mx,
        queueId,
        signal,
        run,
        4,
        !pinned && Boolean(init.background)
      );
    } catch (error) {
      if (ambiguous && !replied) {
        this.forget(peer);
        if (caller.aborted) this.rejected.add(peer);
        else if (!pinned) forgetVerifiedHttpPeer(this.mx, peer);
        if (
          isMindroomRead(method) &&
          init.signal?.aborted &&
          !deadline.expired() &&
          !this.stop.signal.aborted
        )
          void cancelHttpRequest(this.mx, runtime, request, this.stop.signal);
      }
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
