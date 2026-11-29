import { apiConfig } from '../config';
import type {
  ClientMessage,
  ConnectionStatus,
  LiveSegment,
  StreamError,
  TranscriptSegment,
  TranscriptionMode,
} from '../types';
import { parseServerMessage } from './protocol';
import { applySegment, mergeFinals, parseStoredFinals } from './transcript';

/** Longest wait before each reconnect attempt; the list length is the retry budget. */
export const RECONNECT_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000];
/**
 * Each wait is shortened by a random part of up to this fraction of itself, so
 * clients dropped at the same moment (a server restart) spread their retries
 * instead of reconnecting in lockstep. Waits never grow, so the budget still
 * runs out within 31 s, and it lasts at least half that.
 */
export const RECONNECT_JITTER = 0.5;
/** A connection that stays open this long is healthy and earns back the retry budget. */
export const STABLE_CONNECTION_MS = 10_000;
/** Ping interval. If nothing at all arrives between two pings the connection is presumed dead. */
export const HEARTBEAT_INTERVAL_MS = 15_000;
/** How long to wait for the server's "stopped" before closing anyway. */
export const STOP_TIMEOUT_MS = 5_000;
/** Longest wait before each retry of a failed gap fill; the list length is its retry budget. */
export const GAP_FILL_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];

const NORMAL_CLOSURE = 1000;

const CONNECTION_LOST: StreamError = {
  code: 'connection_lost',
  message: 'Lost the connection to the transcription server.',
  retryable: true,
};

export interface ReconnectInfo {
  /** 1-based attempt number. */
  attempt: number;
  maxAttempts: number;
  delayMs: number;
}

/**
 * Fetching the stored finals that the live stream didn't deliver. idle:
 * nothing known to be missing · filling: a fetch is in flight or waiting to
 * be retried · failed: the retries ran out; tried again on the next connection.
 */
export type GapFillStatus = 'idle' | 'filling' | 'failed';

export interface MeetingSocketSnapshot {
  status: ConnectionStatus;
  /** Transcription source reported by the server; kept across reconnects. */
  mode: TranscriptionMode | null;
  /** Identifies the current server session. Non-null exactly when audio may be sent. */
  sessionId: number | null;
  /** Final segments in sequence order, kept across reconnects. */
  segments: readonly LiveSegment[];
  interim: LiveSegment | null;
  /** The server's transcription source has finished for this session. */
  streamComplete: boolean;
  /** Latest problem worth showing; cleared once a session is established. */
  error: StreamError | null;
  /** Set while waiting to reconnect or while a reconnect attempt is in flight. */
  reconnect: ReconnectInfo | null;
  /** Catching up on finals missed while disconnected (or before joining). */
  gapFill: GapFillStatus;
  /** The latest gap fill that added lines: how many, and an id that grows with each fill. */
  lastFill: { id: number; lines: number } | null;
}

const INITIAL_SNAPSHOT: MeetingSocketSnapshot = {
  status: 'idle',
  mode: null,
  sessionId: null,
  segments: [],
  interim: null,
  streamComplete: false,
  error: null,
  reconnect: null,
  gapFill: 'idle',
  lastFill: null,
};

export function meetingStreamUrl(meetingId: string, wsBaseUrl = apiConfig.wsBaseUrl): string {
  return `${wsBaseUrl}/ws/meetings/${encodeURIComponent(meetingId)}/stream`;
}

/**
 * The wait before a retry: `baseMs` less a random part of up to
 * RECONNECT_JITTER of it. `random` returns numbers in [0, 1), like Math.random.
 */
export function jitteredDelay(baseMs: number, random: () => number = Math.random): number {
  return Math.round(baseMs * (1 - RECONNECT_JITTER * random()));
}

/** Loads the stored final segments numbered above `afterSequence`, in sequence order. */
export type FinalsLoader = (
  afterSequence: number,
  signal: AbortSignal,
) => Promise<readonly TranscriptSegment[]>;

export interface MeetingSocketOptions {
  /** Fetches the finals the live stream missed. Without it, gaps stay unfilled. */
  loadFinals?: FinalsLoader;
  /** Random numbers in [0, 1) for the reconnect jitter; Math.random by default. */
  random?: () => number;
}

/**
 * Client for a meeting's live transcription stream.
 *
 * Owns the connection lifecycle (heartbeat, reconnect with jittered
 * exponential backoff, the stop handshake) and the transcript received so far. State is
 * exposed as immutable snapshots through subscribe/getSnapshot, so React can
 * read it with useSyncExternalStore.
 *
 * Gap fill: finals are numbered 1, 2, 3, … per meeting, and the server stores
 * each one before it sends the next transcript message. So when a message
 * reveals finals this client doesn't hold, they can be fetched from the stored
 * transcript, and so can whatever was said while the socket was down: on
 * every new session, when a final skips numbers or an interim result runs
 * ahead of the transcript, and when the session ends, the client loads the
 * stored finals after the ones it has settled and merges them by sequence.
 */
export class MeetingSocket {
  readonly url: string;
  private readonly random: () => number;
  private readonly loadFinals: FinalsLoader | undefined;

  private snapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();

  private socket: WebSocket | null = null;
  /** Reconnect attempts made since the last healthy connection. */
  private attempts = 0;
  private sessionCount = 0;
  private stopping = false;
  private awaitingPong = false;
  private stopWaiters: Array<() => void> = [];

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  /** Every final up to this number is held, or the stored transcript lacks it too. */
  private settledThrough = 0;
  /** Highest final known to exist: the latest final seen, or an interim result's number minus one. */
  private knownThrough = 0;
  private gapFillRequest: AbortController | null = null;
  /** A new session or the end of one asked for a fill while a fetch was in flight. */
  private gapFillAgain = false;
  private gapFillFailures = 0;
  private gapFillTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(url: string, { loadFinals, random = Math.random }: MeetingSocketOptions = {}) {
    this.url = url;
    this.loadFinals = loadFinals;
    this.random = random;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): MeetingSocketSnapshot => this.snapshot;

  /** Opens the stream, or re-opens it after a stop or failure, with a fresh retry budget. */
  connect = (): void => {
    if (this.socket || this.reconnectTimer) return;
    this.attempts = 0;
    this.update({ error: null, reconnect: null });
    this.open();
  };

  /** Sends an audio chunk if the server has confirmed the session; otherwise drops it. */
  sendAudio = (chunk: Blob): boolean => {
    if (this.snapshot.sessionId === null || !this.socket) return false;
    this.socket.send(chunk);
    return true;
  };

  /**
   * Asks the server to flush the transcript and end the session. Resolves once
   * the server confirms (or after STOP_TIMEOUT_MS). Never reconnects.
   */
  stop = (): Promise<void> => {
    this.cancelReconnect();

    if (this.socket?.readyState !== WebSocket.OPEN) {
      this.finishStop();
      return Promise.resolve();
    }

    const stopped = new Promise<void>((resolve) => this.stopWaiters.push(resolve));
    if (!this.stopping) {
      this.stopping = true;
      this.send({ type: 'stop' });
      this.update({ status: 'stopping', sessionId: null });
      this.stopTimer = setTimeout(() => this.finishStop(), STOP_TIMEOUT_MS);
    }
    return stopped;
  };

  /** Closes immediately without a stop handshake or reconnect (e.g. when leaving the page). */
  disconnect = (): void => {
    this.cancelReconnect();
    this.cancelGapFill();
    this.clearStopTimer();
    this.stopping = false;
    this.releaseSocket();
    this.update({ status: 'idle', sessionId: null, interim: null, reconnect: null, gapFill: 'idle' });
    this.resolveStopWaiters();
  };

  private open(): void {
    this.stopping = false;
    this.awaitingPong = false;

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch {
      // Only a malformed URL or a forbidden port throws here, so retrying can't help.
      this.fail({
        code: 'invalid_url',
        message: 'The transcription server address is invalid.',
        retryable: false,
      });
      return;
    }

    this.socket = socket;
    socket.onopen = () => this.handleOpen();
    socket.onmessage = (event: MessageEvent) => this.handleMessage(event);
    socket.onclose = (event: CloseEvent) => this.handleSocketGone(event.code === NORMAL_CLOSURE);
    this.update({ status: this.attempts > 0 ? 'reconnecting' : 'connecting', sessionId: null });
  }

  private handleOpen(): void {
    this.heartbeatTimer = setInterval(() => this.heartbeat(), HEARTBEAT_INTERVAL_MS);
    this.stableTimer = setTimeout(() => this.markHealthy(), STABLE_CONNECTION_MS);
  }

  private handleMessage(event: MessageEvent): void {
    this.awaitingPong = false;
    const message = parseServerMessage(event.data);
    if (!message) return;

    switch (message.type) {
      case 'status':
        if (message.status === 'connected') {
          if (this.stopping) return;
          this.sessionCount += 1;
          this.update({
            status: 'connected',
            mode: message.mode ?? this.snapshot.mode,
            sessionId: this.sessionCount,
            streamComplete: false,
            error: null,
            reconnect: null,
          });
          // Whatever was said before this session started is only in the stored transcript.
          this.fillGaps(true);
        } else if (message.status === 'stream_complete') {
          this.update({ streamComplete: true, interim: null });
          this.fillGaps(true);
        } else {
          // "stopped": the server has flushed everything in response to our stop.
          this.finishStop();
        }
        return;

      case 'transcript':
        this.markHealthy();
        this.applyTranscript(message.segment);
        return;

      case 'error':
        this.handleServerError(message.error);
        return;

      case 'pong':
        return;
    }
  }

  /** The server closes the socket right after an error frame; act on the error itself. */
  private handleServerError(error: StreamError): void {
    this.releaseSocket();
    if (this.stopping) {
      this.update({ error });
      this.finishStop();
    } else if (error.retryable) {
      this.scheduleReconnect(error);
    } else {
      this.fail(error);
    }
  }

  private handleSocketGone(normalClosure: boolean): void {
    this.releaseSocket();
    if (this.stopping) {
      this.finishStop();
    } else if (normalClosure) {
      // The server ended the session on purpose; nothing to recover.
      this.update({ status: 'stopped', sessionId: null, interim: null, reconnect: null });
      this.fillGaps(true);
    } else {
      this.scheduleReconnect(null);
    }
  }

  private heartbeat(): void {
    if (this.awaitingPong) {
      // Not even a pong for a whole interval: the link is dead even if the browser hasn't noticed.
      this.handleSocketGone(false);
      return;
    }
    this.awaitingPong = true;
    this.send({ type: 'ping' });
  }

  private scheduleReconnect(error: StreamError | null): void {
    if (this.attempts >= RECONNECT_DELAYS_MS.length) {
      this.fail(error ?? CONNECTION_LOST);
      return;
    }

    const delayMs = jitteredDelay(RECONNECT_DELAYS_MS[this.attempts], this.random);
    this.attempts += 1;
    this.update({
      status: 'reconnecting',
      sessionId: null,
      interim: null,
      error,
      reconnect: { attempt: this.attempts, maxAttempts: RECONNECT_DELAYS_MS.length, delayMs },
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delayMs);
  }

  private fail(error: StreamError): void {
    this.update({ status: 'failed', sessionId: null, interim: null, error, reconnect: null });
    // The meeting may have ended while this client was away; its last lines are stored.
    this.fillGaps(true);
  }

  private finishStop(): void {
    this.clearStopTimer();
    this.stopping = false;
    this.releaseSocket();
    this.update({ status: 'stopped', sessionId: null, interim: null, reconnect: null });
    this.resolveStopWaiters();
    this.fillGaps(true);
  }

  /** The connection has proven itself, so the retry budget starts over. */
  private markHealthy(): void {
    this.attempts = 0;
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private applyTranscript(segment: LiveSegment): void {
    const current = { segments: this.snapshot.segments, interim: this.snapshot.interim };
    const next = applySegment(current, segment);
    if (next !== current) this.update(next);

    // An interim result previews the final that will take its number, so every
    // final before that one has already been sent (and stored).
    const known = segment.is_final ? segment.sequence : segment.sequence - 1;
    this.knownThrough = Math.max(this.knownThrough, known);
    this.settle(this.settledThrough);
    if (this.knownThrough > this.settledThrough) this.fillGaps(false);
  }

  /**
   * Asks for the stored finals after the settled part of the transcript.
   * `fresh` (a new session, or the end of one) may find lines nothing has
   * announced yet, so it always fetches and starts a new retry budget; a gap
   * revealed by a live message waits for a fetch already under way, and isn't
   * chased again once the retries have run out.
   */
  private fillGaps(fresh: boolean): void {
    if (!this.loadFinals) return;
    if (fresh) {
      this.gapFillFailures = 0;
    } else if (this.snapshot.gapFill === 'failed') {
      return;
    }
    if (this.gapFillRequest) {
      // What it returns is checked for gaps again; a fresh look needs a new fetch.
      this.gapFillAgain ||= fresh;
      return;
    }
    // A scheduled retry fetches with the latest settled point.
    if (this.gapFillTimer !== null) return;
    this.startGapFill(this.loadFinals);
  }

  private startGapFill(loadFinals: FinalsLoader): void {
    const after = this.settledThrough;
    // Every final up to `known` was stored before this client heard of it, so
    // the response settles the transcript at least that far.
    const known = this.knownThrough;
    const request = new AbortController();
    this.gapFillRequest = request;
    this.gapFillAgain = false;
    this.update({ gapFill: 'filling' });

    let loaded: Promise<unknown>;
    try {
      loaded = loadFinals(after, request.signal);
    } catch (error) {
      loaded = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    loaded
      .then((response) => {
        const finals = parseStoredFinals(response);
        // Settling on a response that isn't a list of finals would skip lines for good.
        if (finals === null) throw new Error('The stored transcript came back malformed.');
        return finals;
      })
      .then(
        (finals) => this.gapFillLoaded(request, finals, Math.max(after, known)),
        () => this.gapFillFailed(request, loadFinals),
      );
  }

  private gapFillLoaded(request: AbortController, finals: readonly LiveSegment[], settled: number): void {
    if (this.gapFillRequest !== request) return;
    this.gapFillRequest = null;
    this.gapFillFailures = 0;
    this.mergeStored(finals, settled);
    if (this.gapFillAgain || this.knownThrough > this.settledThrough) this.fillGaps(this.gapFillAgain);
  }

  private gapFillFailed(request: AbortController, loadFinals: FinalsLoader): void {
    // A fetch aborted by disconnect() rejects too; it is no longer this client's business.
    if (this.gapFillRequest !== request) return;
    this.gapFillRequest = null;
    // A fresh fill asked for meanwhile has reset the budget already, so the retry serves it.
    if (this.gapFillFailures >= GAP_FILL_RETRY_DELAYS_MS.length) {
      this.update({ gapFill: 'failed' });
      return;
    }
    const delayMs = jitteredDelay(GAP_FILL_RETRY_DELAYS_MS[this.gapFillFailures], this.random);
    this.gapFillFailures += 1;
    this.gapFillTimer = setTimeout(() => {
      this.gapFillTimer = null;
      this.startGapFill(loadFinals);
    }, delayMs);
  }

  /** Folds stored finals (in sequence order) into the transcript, without duplicates. */
  private mergeStored(finals: readonly LiveSegment[], settled: number): void {
    const { segments, interim, lastFill } = this.snapshot;
    const merged = mergeFinals({ segments, interim }, finals);
    const lines = merged.segments.length - segments.length;
    this.update({
      ...merged,
      gapFill: 'idle',
      lastFill: lines > 0 ? { id: (lastFill?.id ?? 0) + 1, lines } : lastFill,
    });
    // Anything up to the highest returned number that is still missing isn't stored at all.
    const highest = Math.max(settled, finals.at(-1)?.sequence ?? settled);
    this.knownThrough = Math.max(this.knownThrough, highest);
    this.settle(highest);
  }

  /** Settles the transcript through `through`, then past any finals held right after it. */
  private settle(through: number): void {
    let settled = Math.max(this.settledThrough, through);
    const { segments } = this.snapshot;
    let index = segments.findIndex((s) => s.sequence > settled);
    while (index >= 0 && index < segments.length && segments[index].sequence === settled + 1) {
      settled += 1;
      index += 1;
    }
    this.settledThrough = settled;
  }

  private cancelGapFill(): void {
    this.gapFillRequest?.abort();
    this.gapFillRequest = null;
    this.gapFillAgain = false;
    if (this.gapFillTimer !== null) {
      clearTimeout(this.gapFillTimer);
      this.gapFillTimer = null;
    }
  }

  private send(message: ClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  /** Detaches from the current socket (closing it if needed) so its late events are ignored. */
  private releaseSocket(): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    if (this.stableTimer !== null) clearTimeout(this.stableTimer);
    this.heartbeatTimer = null;
    this.stableTimer = null;

    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
      socket.close(NORMAL_CLOSURE);
    }
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearStopTimer(): void {
    if (this.stopTimer !== null) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
  }

  private resolveStopWaiters(): void {
    const waiters = this.stopWaiters;
    this.stopWaiters = [];
    waiters.forEach((resolve) => resolve());
  }

  private update(patch: Partial<MeetingSocketSnapshot>): void {
    const keys = Object.keys(patch) as Array<keyof MeetingSocketSnapshot>;
    if (keys.every((key) => Object.is(this.snapshot[key], patch[key]))) return;
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener());
  }
}
