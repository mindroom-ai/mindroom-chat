import {
  type MouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { EventStatus, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import {
  canvasDocumentKey,
  CANVAS_ESCAPE_MESSAGE,
  CANVAS_LINK_MESSAGE,
  CANVAS_SUBMIT_MESSAGE,
  canvasFrameWindow,
  readCanvasLinkRequest,
  type CanvasColorScheme,
  type CanvasSaved,
} from './canvasDocument';
import {
  buildCanvasErrorContent,
  buildCanvasResponseContent,
  buildCanvasResponsePreview,
  canvasResponseFitsInEvent,
  readCanvasError,
  readCanvasState,
  readCanvasSubmission,
  type CanvasSubmission,
  type CanvasTarget,
} from './canvasMessages';
import type { CanvasTheme } from './canvasTheme';
import { useUndoCountdown } from '../useUndoCountdown';
import { useLocalEchoStatus } from '../useLocalEchoStatus';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { isDesktopApp } from '../../lib/nativeShell';
import { uploadLongTextSidecar } from '../../matrix/send/longTextSidecarUpload';
import { useReportUnsavedAnswer } from '../../navigation/unsavedMessageAnswers';

/** A new snapshot cannot be sent by a click that was already on its way. */
export const CANVAS_SEND_ARM_DELAY_MS = 500;

/** Grace window to undo a gesture-triggered submission before it sends automatically. */
export { SEND_UNDO_DELAY_MS as CANVAS_UNDO_DELAY_MS } from '../useUndoCountdown';

/** Cooldown after Undo or a gesture send, longer than Chromium's ~5 s transient user activation. */
export const CANVAS_GESTURE_COOLDOWN_MS = 5500;

export type CanvasView = {
  eventId: string;
  revisionEventId: string;
  agentUserId: string;
  threadId?: string;
  title: string;
  html: string;
  /** Shown exactly as written, without Chat's styles. */
  raw?: true;
  /** The libraries Chat serves that this revision names. */
  libraries?: string[];
  /** The viewport width a page in the thread is laid out at, shrunk to fit its column. */
  width?: number;
  /** An uploaded page that is still downloading, or could not be loaded. */
  status?: 'loading' | 'failed';
};

export type StagedPhase = 'arming' | 'countdown' | 'paused' | 'ready';

type CanvasUploadRetry = { target: CanvasTarget; page: symbol };

export type Staged = {
  submission: CanvasSubmission;
  phase: StagedPhase;
  /** A refused upload can be retried even after the canvas page or revision changes. */
  retry?: CanvasUploadRetry;
  /** The page submitted again while this answer waited; only then does the user need to hear how to change it. */
  resubmitted?: true;
};

export type RefusedCanvasUpload = Staged & { retry: CanvasUploadRetry; phase: 'paused' | 'ready' };

export type CanvasUploadRecovery = {
  next?: RefusedCanvasUpload;
  record: (submission: CanvasSubmission, refused?: RefusedCanvasUpload) => void;
};

export const inUndoFlow = (staged?: Staged): boolean =>
  staged?.phase === 'countdown' || staged?.phase === 'paused';

// Submissions arrive as canonical JSON (`readCanvasSubmission`), so equal answers stringify equally.
const sameAnswer = (a: CanvasSubmission, b: CanvasSubmission): boolean =>
  a.label === b.label && JSON.stringify(a.data) === JSON.stringify(b.data);

/** The last answer this host sent: its SDK local echo, which also drives the timeline. */
export type SentAnswer = { echo: MatrixEvent; label: string };

export type AnswerState = 'sending' | 'sent' | 'failed' | 'cancelled';

/** Errors the page reported that the user has not sent yet, or the last ones they sent. */
export type PageErrors = { errors: string[]; report?: { echo?: MatrixEvent; errors: string[] } };
const NO_PAGE_ERRORS: PageErrors = { errors: [] };
// Enough to say what went wrong; a page cannot fill the report.
const MAX_PAGE_ERRORS = 5;

// SENT counts as sent: the server has the message even if /sync never brings its copy.
const answerState = (status: EventStatus | null): AnswerState => {
  if (status === EventStatus.NOT_SENT) return 'failed';
  if (status === EventStatus.CANCELLED) return 'cancelled';
  if (status === null || status === EventStatus.SENT) return 'sent';
  return 'sending';
};

const isOpen = (state?: AnswerState): boolean => state === 'sending' || state === 'failed';

/** An answer still sending or failed holds the host: one unresolved answer at a time. */
const isUnresolved = (answer?: SentAnswer): boolean =>
  isOpen(answer && answerState(answer.echo.status));

const STAGE_INTERVAL_MS = 100;

export type CanvasShown = CanvasView & { colorScheme: CanvasColorScheme; theme: CanvasTheme };

const revisionKey = (canvas: CanvasView, htmlKey: string) =>
  `${canvas.revisionEventId}\n${canvas.status ?? 'ready'}\n${canvas.title}\n${htmlKey}`;

export type CanvasHostOptions = {
  mx: MatrixClient;
  room: Room;
  canvas: CanvasView;
  agentName: string;
  colorScheme: CanvasColorScheme;
  theme: CanvasTheme;
  /** Builds a fresh document for a new page, restart or portal destination. */
  build: (shown: CanvasShown) => string;
  buildKey: string;
  placement?: {
    /** Changing the portal target remounts the iframe, not the answer transaction. */
    destination?: HTMLElement;
    canSend: () => boolean;
    onUploadPendingChange: (pending: boolean) => void;
  };
  uploadRecovery?: CanvasUploadRecovery;
  /** A confirmed upload does not need a destination, but may still need authority to send. */
  canFinishUpload?: (retry: boolean) => boolean;
  /** `byUser` is false for what the page saves before the user has worked in it. */
  onSaveState?: (change: CanvasSaved, byUser: boolean) => void;
};

export type CanvasFooter = AnswerState | 'idle' | 'refused';

/**
 * What hosts a canvas page: the page shown and its updates, the answers it offers and their
 * sending, the errors it reports, and the saves it makes. The caller lays it out.
 */
export function useCanvasHost({
  mx,
  room,
  canvas,
  agentName,
  colorScheme,
  theme,
  build,
  buildKey,
  placement,
  uploadRecovery,
  canFinishUpload,
  onSaveState,
}: CanvasHostOptions) {
  const { t } = useTranslation();
  const placementNow = useLatestRef(placement);
  const canFinishUploadNow = useLatestRef(canFinishUpload);
  const destination = placement?.destination;
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The theme is fixed when a revision is shown, so switching themes cannot discard unsent work.
  const [displayed, setDisplayed] = useState<CanvasShown>(() => ({
    ...canvas,
    colorScheme,
    theme,
  }));
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const buildNow = useLatestRef(build);
  // Saving never rebuilds the page; every page shown, and every reload, starts from the latest saved state.
  const doc = useMemo(
    () => buildNow.current(displayed),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [buildNow, displayed, buildKey, destination]
  );
  const docKey = useMemo(() => canvasDocumentKey(doc), [doc]);
  const frameKey = `${displayed.revisionEventId}:${docKey}:${buildKey}`;
  const [escapedFrame, setEscapedFrame] = useState<string>();
  const [linkRequest, setLinkRequest] = useState<{ href: string; wrapper: Window; key: string }>();
  const [staged, setStaged] = useState<Staged>();
  // Once sent, an answer belongs to the SDK and the timeline; the host only shows its status.
  const [lastAnswer, setLastAnswer] = useState<SentAnswer>();
  const [sendError, setSendError] = useState(false);
  // An answer too large for one event is uploaded before its event exists.
  const [uploading, setUploading] = useState(false);
  const [pageErrors, setPageErrors] = useState(NO_PAGE_ERRORS);
  // The listed errors as of the last message, read by the message handler.
  const pageErrorsNow = useRef(pageErrors);
  pageErrorsNow.current = pageErrors;
  // Every error this page reported, so one already sent is not offered again.
  const seenErrors = useRef(new Set<string>());
  // The answer being uploaded; Discard clears it, which cancels sending it.
  const uploadingSubmission = useRef<CanvasSubmission>(undefined);
  const stagedNow = useRef<Staged>(undefined);
  const setUploadPending = useCallback(
    (pending: boolean) => {
      setUploading(pending);
      placementNow.current?.onUploadPendingChange(pending);
    },
    [placementNow]
  );
  const reportUnsavedAnswer = useReportUnsavedAnswer(stagedNow, canvas.eventId);
  const answerVisible = !placement || !!destination;
  useLayoutEffect(() => {
    // The standalone notice may be offscreen when an edit removes the answer slot.
    reportUnsavedAnswer(answerVisible && !!stagedNow.current);
  }, [answerVisible, reportUnsavedAnswer]);
  const updateStaged = useCallback(
    (next: Staged | undefined | ((current: Staged | undefined) => Staged | undefined)) => {
      const current = stagedNow.current;
      const resolved = typeof next === 'function' ? next(current) : next;
      if (resolved === current) return;
      stagedNow.current = resolved;
      if (!!resolved !== !!current) {
        const where = placementNow.current;
        reportUnsavedAnswer(!!resolved && (!where || !!where.destination));
      }
      setStaged(resolved);
    },
    [placementNow, reportUnsavedAnswer]
  );
  const pauseCountdown = useCallback(
    (only?: CanvasSubmission, resubmitted?: true) => {
      updateStaged((current) =>
        current?.phase === 'countdown' && (!only || current.submission === only)
          ? { ...current, phase: 'paused', ...(resubmitted ? { resubmitted } : {}) }
          : current
      );
    },
    [updateStaged]
  );
  const answerStatus = useLocalEchoStatus(lastAnswer?.echo);
  const answer = lastAnswer && answerStatus !== undefined ? answerState(answerStatus) : undefined;
  const answerOpen = isOpen(answer);
  const busy = answerOpen || uploading;
  const busyNow = useLatestRef(busy);
  const countingDown = staged?.phase === 'countdown' && !busy;
  // A layout can hide a destination without removing it, such as while switching row views.
  useLayoutEffect(() => {
    if (countingDown && placementNow.current?.canSend() === false) pauseCountdown();
  });
  // A refused send or an upload happen only while no answer is open, so they take priority.
  let footer: CanvasFooter = answer ?? 'idle';
  if (uploading) footer = 'sending';
  if (sendError || (staged?.retry && !busy)) footer = 'refused';
  const nextRefusedUpload = uploadRecovery?.next;
  const recordUpload = uploadRecovery?.record;
  useLayoutEffect(() => {
    // Use the existing bar as soon as it is free, without replacing a newer answer.
    if (nextRefusedUpload && !staged && !busy) {
      updateStaged((current) => current ?? nextRefusedUpload);
    }
  }, [busy, nextRefusedUpload, staged, updateStaged]);
  // Blocks follow-up auto-sends within the same transient browser activation window.
  const gestureCooldownUntil = useRef(0);
  const loads = useRef({ frameKey, count: 0 });
  const currentFrameKey = useLatestRef(frameKey);
  // A fresh document can show the same revision without sharing the same unsent work.
  const page = useRef(Symbol());
  // Whether the frame may hold work the user has not sent since it loaded or since their last send.
  const touched = useRef(false);
  // Whether the user has worked in this page since it loaded; what the page saves before that is not theirs.
  const used = useRef(false);
  const lastStageAt = useRef(0);
  const latest = useLatestRef({ canvas, colorScheme, theme, onSaveState });
  // Pages can be megabytes, so revisions compare by a hash of their HTML.
  const incomingHtmlKey = useMemo(() => canvasDocumentKey(canvas.html), [canvas.html]);
  const displayedHtmlKey = useMemo(() => canvasDocumentKey(displayed.html), [displayed.html]);
  const handledRevision = useRef(revisionKey(canvas, incomingHtmlKey));
  // The update held behind Load update; its page finishing its download is not a new update.
  const heldRevisionId = useRef<string>(undefined);

  const frameRevisionId = useRef(displayed.revisionEventId);
  // A portal move starts a fresh document, but is not a new page or restart of the answer flow.
  useEffect(() => {
    const shownRevisionId = displayed.revisionEventId;
    // The same revision starting again (a restart after an escape) keeps an answer the user already
    // sent from it and that is still uploading, with its Discard and, if the upload fails, Send.
    const sameRevision = frameRevisionId.current === shownRevisionId;
    frameRevisionId.current = shownRevisionId;
    const current = stagedNow.current;
    const sending =
      sameRevision && current && current.submission === uploadingSubmission.current
        ? current
        : undefined;
    touched.current = !!sending && !sending.retry;
    lastStageAt.current = 0;
    gestureCooldownUntil.current = 0;
    updateStaged(current?.retry ? current : sending);
    setSendError(false);
    // An answer still sending or failed stays, with its Retry and Delete, across a new page.
    setLastAnswer((current) => (isUnresolved(current) ? current : undefined));
    // An update held behind Load update stays held when the same page starts again.
  }, [buildKey, displayed, updateStaged]);

  // Reset error state in layout phase so the previous alert unmounts before paint and before the
  // new iframe can post errors that would race with a passive effect.
  useLayoutEffect(() => {
    page.current = Symbol();
    used.current = false;
    pageErrorsNow.current = NO_PAGE_ERRORS;
    seenErrors.current = new Set();
    setPageErrors(NO_PAGE_ERRORS);
    setLinkRequest(undefined);
  }, [frameKey, destination]);

  // An update loads at once unless it would discard work the user has not sent.
  const incomingRevision = revisionKey(canvas, incomingHtmlKey);
  const displayedRevision = revisionKey(displayed, displayedHtmlKey);
  const displayedRevisionId = displayed.revisionEventId;
  const displayedPending = !!displayed.status;
  useEffect(() => {
    if (incomingRevision === displayedRevision) {
      handledRevision.current = incomingRevision;
      heldRevisionId.current = undefined;
      setUpdateAvailable(false);
      return;
    }
    // Each revision is decided once, so a later re-render cannot drop a newer staged answer.
    if (handledRevision.current === incomingRevision) return;
    handledRevision.current = incomingRevision;
    // A page that finished downloading belongs to the revision already shown.
    const sameRevisionLoaded =
      latest.current.canvas.revisionEventId === displayedRevisionId && displayedPending;
    if (sameRevisionLoaded || (!touched.current && document.activeElement !== frameRef.current)) {
      setDisplayed({
        ...latest.current.canvas,
        colorScheme: latest.current.colorScheme,
        theme: latest.current.theme,
      });
    } else if (heldRevisionId.current !== latest.current.canvas.revisionEventId) {
      heldRevisionId.current = latest.current.canvas.revisionEventId;
      // Confirmed uploads belong to their original page, even if another revision is shown.
      updateStaged((current) =>
        current && (current.retry || current.submission === uploadingSubmission.current)
          ? current
          : undefined
      );
      setUpdateAvailable(true);
    }
  }, [
    incomingRevision,
    displayedRevision,
    displayedRevisionId,
    displayedPending,
    latest,
    updateStaged,
  ]);

  useEffect(() => {
    const handleBlur = () => {
      if (document.activeElement !== frameRef.current) return;
      touched.current = true;
      used.current = true;
    };
    const stageSubmission = (event: MessageEvent, source: Window, trustedGesture: boolean) => {
      // Size reports and other messages leave the snapshot budget alone.
      if (event.data?.type !== CANVAS_SUBMIT_MESSAGE) return;
      const now = Date.now();
      // Bound bridge traffic before parsing; a canvas cannot flood the host with snapshots.
      if (now - lastStageAt.current < STAGE_INTERVAL_MS) {
        pauseCountdown(undefined, true);
        return;
      }
      lastStageAt.current = now;
      const submission = readCanvasSubmission(event, source, { trustedGesture });
      if (!submission) return;
      touched.current = true;
      // A pending snapshot stays exactly what the user is reviewing until they send or discard
      // it, so a canvas cannot swap the payload under the user's click.
      updateStaged((current) => {
        if (!current) {
          const canAutoSend =
            submission.userGesture === true &&
            document.activeElement === frameRef.current &&
            now >= gestureCooldownUntil.current;
          if (canAutoSend) {
            return {
              submission,
              phase:
                busyNow.current || placementNow.current?.canSend() === false
                  ? 'paused'
                  : 'countdown',
            };
          }
          return { submission, phase: 'arming' };
        }
        if (sameAnswer(current.submission, submission)) return current;
        if (current.resubmitted && current.phase !== 'countdown') return current;
        return {
          ...current,
          phase: current.phase === 'countdown' ? 'paused' : current.phase,
          resubmitted: true,
        };
      });
    };
    const handleMessage = (event: MessageEvent) => {
      const wrapper = frameRef.current?.contentWindow;
      if (wrapper && event.source === wrapper && event.origin === 'null') {
        if (event.data?.type === CANVAS_ESCAPE_MESSAGE) {
          // The wrapper reports that the canvas frame tried to load something else.
          setEscapedFrame(currentFrameKey.current);
          return;
        }
        if (event.data?.type === CANVAS_LINK_MESSAGE) {
          const href = readCanvasLinkRequest(event.data);
          if (href !== undefined) {
            // The dialog covers Undo and takes Escape, so stop any running countdown now.
            pauseCountdown();
            const key = currentFrameKey.current;
            // A page cannot replace the address while the user is reviewing it.
            setLinkRequest((current) =>
              current?.key === key && current.wrapper === wrapper ? current : { href, wrapper, key }
            );
          }
          return;
        }
        stageSubmission(event, wrapper, true);
        return;
      }
      const frame = canvasFrameWindow(frameRef.current);
      if (!frame || event.source !== frame) return;
      const saved = readCanvasState(event, frame);
      if (saved !== undefined) {
        // The page's own focus() cannot fake user activation; focus is the fallback where it is unknown.
        const byUser = saved.user ?? (used.current || document.activeElement === frameRef.current);
        latest.current.onSaveState?.(saved.change, byUser);
        return;
      }
      const error = readCanvasError(event, frame);
      if (error !== undefined) {
        const listed = pageErrorsNow.current;
        // A report still sending or failed may return to the list, so its errors count toward the five.
        const { report } = listed;
        const held =
          report?.echo && isOpen(answerState(report.echo.status)) ? report.errors.length : 0;
        // Only listed errors are remembered, so a page throwing endlessly stores five at a time.
        if (seenErrors.current.has(error) || listed.errors.length + held >= MAX_PAGE_ERRORS) return;
        seenErrors.current.add(error);
        const next = { ...listed, errors: [...listed.errors, error] };
        pageErrorsNow.current = next;
        setPageErrors(next);
        return;
      }
      // Direct inner-frame submissions never carry trusted gesture attestation.
      stageSubmission(event, frame, false);
    };
    window.addEventListener('blur', handleBlur);
    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('message', handleMessage);
    };
  }, [busyNow, currentFrameKey, latest, mx, pauseCountdown, placementNow, updateStaged]);

  const target = useMemo(
    () => ({
      eventId: displayed.eventId,
      revisionEventId: displayed.revisionEventId,
      agentUserId: displayed.agentUserId,
      agentName,
      threadId: displayed.threadId,
    }),
    [
      agentName,
      displayed.agentUserId,
      displayed.eventId,
      displayed.revisionEventId,
      displayed.threadId,
    ]
  );

  // Hands one event to the SDK; from then on its local echo carries the answer's status.
  const deliver = useCallback(
    (
      eventContent: Record<string, unknown>,
      label: string,
      submission: CanvasSubmission
    ): boolean => {
      const txnId = mx.makeTxnId();
      let sending: Promise<unknown>;
      try {
        // The relation travels in the content. The SDK adds the local echo before this returns.
        sending = mx.sendMessage(room.roomId, eventContent as never, txnId);
      } catch {
        return false;
      }
      // A failure shows through the echo's status, here and in the timeline.
      sending.catch(() => undefined);
      const echo = room.getEventForTxnId(txnId);
      // A newer snapshot staged during an upload stays.
      const sent = stagedNow.current;
      if (sent?.submission === submission) {
        if (submission.userGesture === true) {
          gestureCooldownUntil.current = Date.now() + CANVAS_GESTURE_COOLDOWN_MS;
        }
        updateStaged(undefined);
        // A replay from another page does not account for the work in this one.
        if (!sent.retry || sent.retry.page === page.current) touched.current = false;
      }
      setLastAnswer(echo ? { echo, label } : undefined);
      return true;
    },
    [mx, room, updateStaged]
  );

  const handleSend = useCallback((): boolean => {
    const currentStaged = stagedNow.current;
    if (!currentStaged || currentStaged.phase === 'arming' || busyNow.current) return false;
    const { submission, retry } = currentStaged;
    const where = placementNow.current;
    if (where ? !where.canSend() : retry && canFinishUploadNow.current?.(true) === false) {
      pauseCountdown(submission);
      return false;
    }
    if (uploadingSubmission.current === submission) return false;
    const label = submission.label ?? t('mindroomUi.canvas.unlabeled');
    const content = buildCanvasResponseContent(retry?.target ?? target, submission);
    setSendError(false);
    // Until the answer is handed to the SDK, the frame still holds the user's work, so an update
    // during an upload waits for "Load update" and a failed upload can be tried again.
    const refused = () => {
      setSendError(true);
      // Do not loop auto-send after a refusal; leave it paused for an explicit retry.
      pauseCountdown(submission);
      // The snapshot stays unsent, so an update must not replace the page without asking.
      touched.current = true;
    };
    if (canvasResponseFitsInEvent(content)) {
      if (!deliver(content, label, submission)) {
        refused();
        return false;
      }
      return true;
    }
    // Too large for one event: upload the whole answer and send a preview that points at it,
    // as MindRoom sends long replies. The snapshot stays until the preview is handed to the SDK,
    // and Discard until then cancels the answer. Leaving the timeline does not cancel it.
    uploadingSubmission.current = submission;
    setUploadPending(true);
    pauseCountdown(submission);
    if (retry) recordUpload?.(submission);
    const originalPage = page.current;
    const uploadRefused = () => {
      if (!recordUpload) {
        refused();
        return;
      }
      const failed: RefusedCanvasUpload = {
        submission,
        retry: retry ?? { target, page: originalPage },
        phase: inUndoFlow(currentStaged) ? 'paused' : 'ready',
      };
      // This callback reaches the inline owner even after a handoff or row eviction.
      recordUpload(submission, failed);
      updateStaged((current) =>
        current?.submission === submission ? { ...current, ...failed } : current
      );
    };
    const current = () => uploadingSubmission.current === submission;
    uploadLongTextSidecar(mx, room, content, buildCanvasResponsePreview(content))
      .then((preview) => {
        if (!current()) return;
        if (
          canFinishUploadNow.current?.(!!retry) === false ||
          !deliver(preview, label, submission)
        ) {
          uploadRefused();
        }
      })
      .catch(() => {
        if (current()) uploadRefused();
      })
      .finally(() => {
        if (!current()) return;
        uploadingSubmission.current = undefined;
        setUploadPending(false);
      });
    return true;
  }, [
    busyNow,
    canFinishUploadNow,
    deliver,
    mx,
    pauseCountdown,
    placementNow,
    recordUpload,
    room,
    setUploadPending,
    t,
    target,
    updateStaged,
  ]);

  const sendNow = useLatestRef(handleSend);
  const { start: startUndoCountdown } = useUndoCountdown();
  const stagedSubmission = staged?.submission;
  const timerPhase = staged?.phase === 'arming' ? 'arming' : countingDown ? 'countdown' : undefined;
  const pauseForLink = timerPhase === 'countdown' && linkRequest?.key === frameKey;
  useEffect(() => {
    if (!stagedSubmission || !timerPhase) return undefined;
    // A submission can also arrive after the link request, including in the same render.
    if (pauseForLink) {
      pauseCountdown(stagedSubmission);
      return undefined;
    }
    if (timerPhase === 'countdown') {
      return startUndoCountdown(() => {
        const current = stagedNow.current;
        if (current?.submission === stagedSubmission && current.phase === 'countdown') {
          sendNow.current();
        }
      });
    }
    const timer = window.setTimeout(() => {
      const current = stagedNow.current;
      if (current?.submission === stagedSubmission && current.phase === 'arming') {
        updateStaged({ ...current, phase: 'ready' });
      }
    }, CANVAS_SEND_ARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [
    pauseCountdown,
    pauseForLink,
    sendNow,
    stagedSubmission,
    startUndoCountdown,
    timerPhase,
    updateStaged,
  ]);

  const reportStatus = useLocalEchoStatus(pageErrors.report?.echo);
  const reportState =
    pageErrors.report?.echo && reportStatus !== undefined ? answerState(reportStatus) : undefined;
  // One report at a time, as with answers; new errors keep collecting meanwhile.
  const reportOpen = isOpen(reportState);
  useEffect(() => {
    // A report the user deleted after it failed was never sent, so its errors are offered again.
    if (reportState === 'cancelled') {
      setPageErrors((current) => ({
        errors: [...(current.report?.errors ?? []), ...current.errors],
      }));
    }
  }, [reportState]);

  // The user sees the errors before choosing to send them, as with an answer.
  const handleReport = useCallback(() => {
    if (reportOpen || pageErrors.errors.length === 0) return;
    const sent = pageErrors.errors;
    const content = buildCanvasErrorContent(target, sent);
    const txnId = mx.makeTxnId();
    try {
      // A failure shows through the echo's status, here and in the timeline.
      mx.sendMessage(room.roomId, content as never, txnId).catch(() => undefined);
    } catch {
      return;
    }
    const echo = room.getEventForTxnId(txnId) ?? undefined;
    setPageErrors((current) => ({
      errors: current.errors.filter((error) => !sent.includes(error)),
      report: { echo, errors: sent },
    }));
  }, [mx, pageErrors, reportOpen, room, target]);

  const handleDiscard = useCallback(() => {
    const current = stagedNow.current;
    // Discarding the answer being uploaded cancels it; a newer snapshot leaves that upload alone.
    if (current && uploadingSubmission.current === current.submission) {
      uploadingSubmission.current = undefined;
      setUploadPending(false);
    }
    if (current?.retry) recordUpload?.(current.submission);
    if (inUndoFlow(current)) {
      gestureCooldownUntil.current = Date.now() + CANVAS_GESTURE_COOLDOWN_MS;
      if (frameRef.current && document.activeElement === frameRef.current) {
        frameRef.current.blur();
      }
    }
    updateStaged(undefined);
    setSendError(false);
  }, [recordUpload, setUploadPending, updateStaged]);

  const handleLoad = useCallback(() => {
    if (loads.current.frameKey !== frameKey) loads.current = { frameKey, count: 0 };
    loads.current.count += 1;
    // The wrapper's document is inline and nothing inside may navigate it, so a later load is an escape.
    if (loads.current.count > 1) setEscapedFrame(frameKey);
  }, [frameKey]);

  const escaped = escapedFrame === frameKey;
  const linkDialog =
    !escaped && !displayed.status && linkRequest?.key === frameKey
      ? {
          href: linkRequest.href,
          onClose: () => setLinkRequest(undefined),
          onOpen: (event: MouseEvent<HTMLButtonElement>) => {
            if (
              !event.nativeEvent.isTrusted ||
              linkRequest.wrapper !== frameRef.current?.contentWindow
            ) {
              event.preventDefault();
              return;
            }
            setLinkRequest(undefined);
            // Electron's existing trusted-click handler takes the button's data-open-external.
            if (!isDesktopApp()) window.open(linkRequest.href, '_blank', 'noopener,noreferrer');
          },
        }
      : undefined;

  const canYield = useCallback(
    () =>
      !touched.current && !stagedNow.current && !uploadingSubmission.current && !busyNow.current,
    [busyNow]
  );

  return {
    frameRef,
    displayed,
    doc,
    frameKey,
    staged,
    countingDown,
    lastAnswer,
    answer,
    busy,
    footer,
    send: handleSend,
    pause: pauseCountdown,
    canYield,
    discard: handleDiscard,
    pageErrors,
    reportState,
    reportOpen,
    report: handleReport,
    updateAvailable,
    loadUpdate: () => setDisplayed({ ...canvas, colorScheme, theme }),
    escaped,
    linkDialog,
    handleLoad,
    // An answer waiting or sending belongs to the version shown, so the version stays until it resolves.
    locked: !!staged || busy,
    /** The user chose another page, as with Load update, so it replaces this one at once. */
    chosen: () => {
      touched.current = false;
    },
  };
}

export type CanvasHost = ReturnType<typeof useCanvasHost>;
