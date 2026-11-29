import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeWebSocket, transcriptFrame } from '../test/fakeWebSocket';
import type { TranscriptSegment } from '../types';
import {
  GAP_FILL_RETRY_DELAYS_MS,
  HEARTBEAT_INTERVAL_MS,
  MeetingSocket,
  RECONNECT_DELAYS_MS,
  RECONNECT_JITTER,
  STABLE_CONNECTION_MS,
  STOP_TIMEOUT_MS,
  jitteredDelay,
  meetingStreamUrl,
} from './websocket';

const STREAM_URL = 'ws://backend.test/ws/meetings/meeting-1/stream';

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.install();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A random source that always draws 0, so every wait is its full base delay. */
const NO_JITTER = () => 0;

function connect(loadFinals?: ManualLoader['load']): MeetingSocket {
  const socket = new MeetingSocket(STREAM_URL, { random: NO_JITTER, loadFinals });
  socket.connect();
  return socket;
}

interface PendingFetch {
  after: number;
  signal: AbortSignal;
  resolve: (segments: readonly TranscriptSegment[]) => void;
  reject: (error: Error) => void;
}

/** A gap-fill loader whose fetches the test answers by hand. */
interface ManualLoader {
  load: (after: number, signal: AbortSignal) => Promise<readonly TranscriptSegment[]>;
  fetches: PendingFetch[];
  /** The fetch made most recently. */
  readonly last: PendingFetch;
}

/** Rejects a fetch when it is aborted, as axios does, unless told to ignore the abort. */
function manualLoader({ honorAbort = true }: { honorAbort?: boolean } = {}): ManualLoader {
  const fetches: PendingFetch[] = [];
  return {
    fetches,
    load: (after, signal) =>
      new Promise((resolve, reject) => {
        fetches.push({ after, signal, resolve, reject });
        if (honorAbort) signal.addEventListener('abort', () => reject(new Error('canceled')));
      }),
    get last() {
      const fetch = fetches.at(-1);
      if (!fetch) throw new Error('Nothing has been fetched');
      return fetch;
    },
  };
}

/** Stored finals as the REST API returns them; same ids as transcriptFrame's. */
const stored = (...sequences: number[]): TranscriptSegment[] =>
  sequences.map((sequence) => ({
    id: `segment-${String(sequence)}`,
    meeting_id: 'meeting-1',
    speaker: 'Speaker 1',
    text: `Sentence ${String(sequence)}`,
    timestamp: 1.5,
    confidence: 0.9,
    is_final: true,
    sequence,
  }));

/** Lets a settled fetch's handlers run. */
const settle = () => vi.advanceTimersByTimeAsync(0);

const sequences = (socket: MeetingSocket) => socket.getSnapshot().segments.map((s) => s.sequence);

/** Deterministic numbers in [0, 1) from a seed (mulberry32). */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Drops the current connection abnormally and waits out the backoff delay. */
function dropAndWait(delayMs: number, code = 1006): void {
  FakeWebSocket.latest.serverClose(code);
  vi.advanceTimersByTime(delayMs);
}

describe('meetingStreamUrl', () => {
  it('appends the stream path to the WebSocket base', () => {
    expect(meetingStreamUrl('abc 1', 'wss://api.example.com')).toBe(
      'wss://api.example.com/ws/meetings/abc%201/stream',
    );
  });
});

describe('MeetingSocket session', () => {
  it('sends audio only after the server confirms the session, and records the mode', () => {
    const socket = connect();
    const ws = FakeWebSocket.latest;
    const chunk = new Blob(['audio']);
    expect(ws.url).toBe(STREAM_URL);

    ws.open();
    expect(socket.getSnapshot().status).toBe('connecting');
    expect(socket.sendAudio(chunk)).toBe(false);

    ws.receive({ type: 'status', status: 'connected', mode: 'mock' });
    expect(socket.getSnapshot()).toMatchObject({ status: 'connected', mode: 'mock', sessionId: 1 });
    expect(socket.sendAudio(chunk)).toBe(true);
    expect(ws.sentAudio).toEqual([chunk]);
  });

  it('flags when the transcription source has finished', () => {
    const socket = connect();
    FakeWebSocket.latest.accept('mock');
    FakeWebSocket.latest.receive({ type: 'status', status: 'stream_complete' });
    expect(socket.getSnapshot()).toMatchObject({ status: 'connected', streamComplete: true });
  });

  it('notifies subscribers only when the snapshot changes', () => {
    const socket = connect();
    const listener = vi.fn();
    socket.subscribe(listener);
    const ws = FakeWebSocket.latest;

    ws.accept();
    expect(listener).toHaveBeenCalledTimes(1);
    ws.receive({ type: 'pong' });
    ws.receiveRaw('not json');
    ws.receive({ type: 'transcript', id: 'x', text: 'no sequence' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('ignores socket events after disconnect', () => {
    const socket = connect();
    const ws = FakeWebSocket.latest;
    ws.accept();
    socket.disconnect();

    expect(ws.closedByClient).toBe(1000);
    ws.serverClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(socket.getSnapshot().status).toBe('idle');
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});

describe('MeetingSocket reconnect policy', () => {
  it('backs off at most 1, 2, 4, 8 and 16 seconds, then gives up', () => {
    const socket = connect();

    RECONNECT_DELAYS_MS.forEach((delayMs, index) => {
      FakeWebSocket.latest.serverClose(1006);
      expect(socket.getSnapshot()).toMatchObject({
        status: 'reconnecting',
        reconnect: { attempt: index + 1, maxAttempts: 5, delayMs },
      });

      const created = FakeWebSocket.instances.length;
      vi.advanceTimersByTime(delayMs - 1);
      expect(FakeWebSocket.instances).toHaveLength(created);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(created + 1);
    });
    expect(RECONNECT_DELAYS_MS).toEqual([1000, 2000, 4000, 8000, 16000]);

    FakeWebSocket.latest.serverClose(1006);
    expect(socket.getSnapshot()).toMatchObject({
      status: 'failed',
      reconnect: null,
      error: { code: 'connection_lost' },
    });
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(6);
  });

  it('does not refill the retry budget merely because a connection opened', () => {
    // A server that accepts and immediately drops the connection must not be retried forever.
    const socket = connect();
    for (const delayMs of RECONNECT_DELAYS_MS) {
      FakeWebSocket.latest.accept();
      dropAndWait(delayMs, 1011);
    }
    FakeWebSocket.latest.accept();
    FakeWebSocket.latest.serverClose(1011);

    expect(socket.getSnapshot().status).toBe('failed');
  });

  it('refills the retry budget once a connection stays open for 10 seconds', () => {
    const socket = connect();
    RECONNECT_DELAYS_MS.slice(0, 4).forEach((delayMs) => dropAndWait(delayMs));

    FakeWebSocket.latest.accept();
    vi.advanceTimersByTime(STABLE_CONNECTION_MS - 1);
    FakeWebSocket.latest.serverClose(1006);
    expect(socket.getSnapshot().reconnect).toMatchObject({ attempt: 5, delayMs: 16_000 });

    vi.advanceTimersByTime(16_000);
    FakeWebSocket.latest.accept();
    vi.advanceTimersByTime(STABLE_CONNECTION_MS);
    FakeWebSocket.latest.serverClose(1006);
    expect(socket.getSnapshot().reconnect).toMatchObject({ attempt: 1, delayMs: 1000 });
  });

  it('refills the retry budget when a transcript arrives', () => {
    const socket = connect();
    RECONNECT_DELAYS_MS.slice(0, 4).forEach((delayMs) => dropAndWait(delayMs));

    FakeWebSocket.latest.accept();
    FakeWebSocket.latest.receive(transcriptFrame());
    FakeWebSocket.latest.serverClose(1006);
    expect(socket.getSnapshot().reconnect).toMatchObject({ attempt: 1 });
  });

  it('stops retrying after a non-retryable error and surfaces its message', () => {
    const socket = connect();
    const ws = FakeWebSocket.latest;
    ws.accept();
    ws.receive({
      type: 'error',
      code: 'meeting_ended',
      message: 'This meeting has already ended.',
      retryable: false,
    });
    ws.serverClose(1008);

    expect(socket.getSnapshot()).toMatchObject({
      status: 'failed',
      sessionId: null,
      error: { code: 'meeting_ended', message: 'This meeting has already ended.', retryable: false },
    });
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('retries after a retryable error while showing its message', () => {
    const socket = connect();
    FakeWebSocket.latest.accept();
    FakeWebSocket.latest.receive({
      type: 'error',
      code: 'too_many_connections',
      message: 'Too many live sessions right now.',
      retryable: true,
    });

    expect(socket.getSnapshot()).toMatchObject({
      status: 'reconnecting',
      error: { message: 'Too many live sessions right now.' },
    });
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    FakeWebSocket.latest.accept();
    expect(socket.getSnapshot()).toMatchObject({ status: 'connected', error: null, sessionId: 2 });
  });

  it('reconnects after the server closes a socket that fell behind (slow_consumer, 1013)', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    loader.last.resolve([]);
    await settle();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 1 }));
    FakeWebSocket.latest.receive({
      type: 'error',
      code: 'slow_consumer',
      message: 'Your connection fell behind the live transcript.',
      retryable: true,
    });
    FakeWebSocket.latest.serverClose(1013);

    expect(socket.getSnapshot()).toMatchObject({
      status: 'reconnecting',
      sessionId: null,
      error: { code: 'slow_consumer', message: 'Your connection fell behind the live transcript.' },
      reconnect: { attempt: 1, delayMs: RECONNECT_DELAYS_MS[0] },
    });
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0]);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // The new session continues from the live position, and the lines spoken
    // in between come from the stored transcript.
    FakeWebSocket.latest.accept();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 5 }));
    expect(socket.getSnapshot()).toMatchObject({ status: 'connected', error: null, sessionId: 2 });
    expect(sequences(socket)).toEqual([1, 5]);
    expect(loader.last.after).toBe(1);
    loader.last.resolve(stored(2, 3, 4));
    await settle();
    expect(sequences(socket)).toEqual([1, 2, 3, 4, 5]);
  });

  it('treats a normal closure from the server as the end of the session', () => {
    const socket = connect();
    FakeWebSocket.latest.accept();
    FakeWebSocket.latest.serverClose(1000);

    expect(socket.getSnapshot().status).toBe('stopped');
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('starts over with a fresh budget when retried manually', () => {
    const socket = connect();
    FakeWebSocket.latest.accept();
    FakeWebSocket.latest.receive({
      type: 'error',
      code: 'session_time_limit',
      message: 'Demo sessions are limited to 10 minutes.',
      retryable: false,
    });
    expect(socket.getSnapshot().status).toBe('failed');

    socket.connect();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(socket.getSnapshot()).toMatchObject({ status: 'connecting', error: null });
  });

  it('reconnects when the server stops answering pings', () => {
    const socket = connect();
    const ws = FakeWebSocket.latest;
    ws.accept();

    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(ws.sentMessages).toEqual([{ type: 'ping' }]);
    ws.receive({ type: 'pong' });
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(socket.getSnapshot().status).toBe('connected');

    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(socket.getSnapshot().status).toBe('reconnecting');
    expect(ws.closedByClient).toBe(1000);
  });
});

describe('MeetingSocket reconnect jitter', () => {
  it('waits between half and all of each base delay, as the random source decides', () => {
    const draws = [0.5, 0, 0.999, 0.25, 1 - Number.EPSILON];
    const random = vi.fn(() => draws.shift() ?? 0);
    const socket = new MeetingSocket(STREAM_URL, { random });
    socket.connect();

    const waits: number[] = [];
    for (let attempt = 1; attempt <= RECONNECT_DELAYS_MS.length; attempt += 1) {
      FakeWebSocket.latest.serverClose(1006);
      const reconnect = socket.getSnapshot().reconnect;
      expect(reconnect).toMatchObject({ attempt, maxAttempts: RECONNECT_DELAYS_MS.length });
      const delayMs = reconnect?.delayMs ?? 0;
      waits.push(delayMs);

      const created = FakeWebSocket.instances.length;
      vi.advanceTimersByTime(delayMs - 1);
      expect(FakeWebSocket.instances).toHaveLength(created);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(created + 1);
    }

    // 1000 × (1 − 0.5 × 0.5), 2000 × 1, 4000 × (1 − 0.5 × 0.999), 8000 × 0.875, 16000 × ~0.5
    expect(waits).toEqual([750, 2000, 2002, 7000, 8000]);
    expect(random).toHaveBeenCalledTimes(5);

    // Jitter changes the waits, not the budget: the sixth drop gives up.
    FakeWebSocket.latest.serverClose(1006);
    expect(socket.getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'connection_lost' } });
  });

  it('spreads the first retries of clients dropped together across half the base delay', () => {
    const random = seededRandom(42);
    const firstWaits = Array.from({ length: 200 }, () => {
      const socket = new MeetingSocket(STREAM_URL, { random });
      socket.connect();
      FakeWebSocket.latest.serverClose(1006);
      const delayMs = socket.getSnapshot().reconnect?.delayMs ?? 0;
      socket.disconnect();
      return delayMs;
    });

    const base = RECONNECT_DELAYS_MS[0];
    expect(Math.min(...firstWaits)).toBeGreaterThanOrEqual(base * (1 - RECONNECT_JITTER));
    expect(Math.max(...firstWaits)).toBeLessThanOrEqual(base);
    // Not in lockstep: the waits cover the window instead of bunching up.
    expect(Math.min(...firstWaits)).toBeLessThan(base * 0.55);
    expect(Math.max(...firstWaits)).toBeGreaterThan(base * 0.95);
    expect(new Set(firstWaits).size).toBeGreaterThan(100);
  });

  it('uses Math.random unless given a random source', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(jitteredDelay(4_000)).toBe(3_000);

    const socket = new MeetingSocket(STREAM_URL);
    socket.connect();
    FakeWebSocket.latest.serverClose(1006);
    expect(socket.getSnapshot().reconnect).toMatchObject({ attempt: 1, delayMs: 750 });
  });
});

describe('MeetingSocket stop', () => {
  it('sends stop, keeps flushed segments and resolves on "stopped" without reconnecting', async () => {
    const socket = connect();
    const ws = FakeWebSocket.latest;
    ws.accept();

    const stopped = socket.stop();
    expect(ws.sentMessages).toEqual([{ type: 'stop' }]);
    expect(socket.getSnapshot()).toMatchObject({ status: 'stopping', sessionId: null });
    expect(socket.sendAudio(new Blob(['late']))).toBe(false);

    ws.receive(transcriptFrame({ sequence: 7, text: 'Last words.' }));
    ws.receive({ type: 'status', status: 'stopped' });
    await stopped;
    ws.serverClose(1000);

    expect(socket.getSnapshot().status).toBe('stopped');
    expect(socket.getSnapshot().segments.map((s) => s.text)).toEqual(['Last words.']);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('closes anyway if the server never acknowledges', async () => {
    const socket = connect();
    const ws = FakeWebSocket.latest;
    ws.accept();

    const stopped = socket.stop();
    vi.advanceTimersByTime(STOP_TIMEOUT_MS);
    await stopped;

    expect(socket.getSnapshot().status).toBe('stopped');
    expect(ws.closedByClient).toBe(1000);
  });

  it('cancels a pending reconnect', async () => {
    const socket = connect();
    FakeWebSocket.latest.serverClose(1006);
    expect(socket.getSnapshot().status).toBe('reconnecting');

    await socket.stop();
    vi.advanceTimersByTime(60_000);
    expect(socket.getSnapshot().status).toBe('stopped');
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});

describe('MeetingSocket transcript', () => {
  it('orders segments by sequence and drops replays after a reconnect', () => {
    const socket = connect();
    FakeWebSocket.latest.accept();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 1 }));
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 3 }));
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 2 }));

    dropAndWait(RECONNECT_DELAYS_MS[0]);
    FakeWebSocket.latest.accept();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 3 }));
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 4 }));

    const { segments, sessionId } = socket.getSnapshot();
    expect(segments.map((s) => s.sequence)).toEqual([1, 2, 3, 4]);
    expect(sessionId).toBe(2);
  });

  it('shows the latest interim result until a final supersedes it', () => {
    const socket = connect();
    const ws = FakeWebSocket.latest;
    ws.accept();
    const interim = { id: 'interim-meeting-1', speaker: '', is_final: false };

    ws.receive(transcriptFrame({ ...interim, sequence: 10, text: 'Hello' }));
    ws.receive(transcriptFrame({ ...interim, sequence: 11, text: 'Hello wor' }));
    expect(socket.getSnapshot().interim?.text).toBe('Hello wor');

    ws.receive(transcriptFrame({ sequence: 12, text: 'Hello world.' }));
    ws.receive(transcriptFrame({ ...interim, sequence: 11, text: 'Hello wor' }));
    expect(socket.getSnapshot().interim).toBeNull();
    expect(socket.getSnapshot().segments.map((s) => s.text)).toEqual(['Hello world.']);
  });
});

describe('MeetingSocket gap fill', () => {
  it('loads the lines spoken before it joined', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept('mock');
    expect(loader.fetches.map((f) => f.after)).toEqual([0]);
    expect(socket.getSnapshot().gapFill).toBe('filling');

    loader.last.resolve(stored(1, 2, 3));
    await settle();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 4 }));

    expect(sequences(socket)).toEqual([1, 2, 3, 4]);
    expect(socket.getSnapshot().gapFill).toBe('idle');
    expect(loader.fetches).toHaveLength(1);
  });

  it('fetches what was said while disconnected as soon as the next session starts', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    loader.last.resolve([]);
    await settle();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 1 }));
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 2 }));

    dropAndWait(RECONNECT_DELAYS_MS[0]);
    FakeWebSocket.latest.accept();
    // Nobody has spoken since the reconnect, so only the fetch can tell what was missed.
    expect(loader.last.after).toBe(2);
    loader.last.resolve(stored(3, 4));
    await settle();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 5 }));

    expect(sequences(socket)).toEqual([1, 2, 3, 4, 5]);
    expect(loader.fetches).toHaveLength(2);
  });

  it('fills a gap a live final reveals, keeping what arrives meanwhile, without duplicates', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    const ws = FakeWebSocket.latest;
    ws.accept();
    loader.last.resolve([]);
    await settle();

    ws.receive(transcriptFrame({ sequence: 1 }));
    ws.receive(transcriptFrame({ sequence: 4 }));
    expect(loader.fetches.map((f) => f.after)).toEqual([0, 1]);

    // Live results keep coming while the fetch is in flight.
    ws.receive(transcriptFrame({ sequence: 5 }));
    ws.receive(transcriptFrame({ id: 'interim-meeting-1', sequence: 6, is_final: false, text: 'And' }));
    expect(sequences(socket)).toEqual([1, 4, 5]);

    loader.last.resolve(stored(2, 3, 4, 5));
    await settle();
    expect(sequences(socket)).toEqual([1, 2, 3, 4, 5]);
    expect(socket.getSnapshot().interim?.text).toBe('And');
    expect(socket.getSnapshot().gapFill).toBe('idle');

    ws.receive(transcriptFrame({ sequence: 6 }));
    expect(sequences(socket)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(socket.getSnapshot().interim).toBeNull();
    expect(loader.fetches).toHaveLength(2);
  });

  it('fills a gap an interim result reveals before its final arrives', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    const ws = FakeWebSocket.latest;
    ws.accept();
    loader.last.resolve([]);
    await settle();

    ws.receive(transcriptFrame({ sequence: 1 }));
    // Interim 4 previews final 4, so finals 2 and 3 exist already.
    ws.receive(transcriptFrame({ id: 'interim-meeting-1', sequence: 4, is_final: false, text: 'So' }));
    expect(loader.last.after).toBe(1);
    loader.last.resolve(stored(2, 3));
    await settle();

    expect(sequences(socket)).toEqual([1, 2, 3]);
    expect(socket.getSnapshot().interim?.sequence).toBe(4);
    expect(loader.fetches).toHaveLength(2);
  });

  it('fetches again when a gap opens while a fetch is in flight', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 3 }));
    expect(loader.fetches).toHaveLength(1); // waits for the fetch already under way

    loader.last.resolve([]); // sent before final 3 was known
    await settle();
    expect(loader.fetches.map((f) => f.after)).toEqual([0, 0]);
    loader.last.resolve(stored(1, 2, 3));
    await settle();

    expect(sequences(socket)).toEqual([1, 2, 3]);
    expect(loader.fetches).toHaveLength(2);
  });

  it('does not chase finals that the stored transcript lacks too', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    const ws = FakeWebSocket.latest;
    ws.accept();
    loader.last.resolve([]);
    await settle();

    ws.receive(transcriptFrame({ sequence: 1 }));
    ws.receive(transcriptFrame({ sequence: 5 }));
    // 3 and 4 were never stored (the server logs such failures), and 5 isn't stored yet.
    loader.last.resolve(stored(2));
    await settle();
    ws.receive(transcriptFrame({ sequence: 6 }));

    expect(sequences(socket)).toEqual([1, 2, 5, 6]);
    expect(loader.fetches).toHaveLength(2);
  });

  it('retries a failed fetch on a bounded budget, then reports it until the next session', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();

    for (const delayMs of GAP_FILL_RETRY_DELAYS_MS) {
      loader.last.reject(new Error('Network Error'));
      await settle();
      expect(socket.getSnapshot().gapFill).toBe('filling');
      const made = loader.fetches.length;
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(loader.fetches).toHaveLength(made);
      await vi.advanceTimersByTimeAsync(1);
      expect(loader.fetches).toHaveLength(made + 1);
    }
    loader.last.reject(new Error('Network Error'));
    await settle();
    expect(socket.getSnapshot().gapFill).toBe('failed');
    expect(loader.fetches).toHaveLength(1 + GAP_FILL_RETRY_DELAYS_MS.length);

    // Gaps the live stream reveals now wait for the next session instead of hammering the API.
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 1 }));
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 5 }));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(loader.fetches).toHaveLength(4);

    dropAndWait(RECONNECT_DELAYS_MS[0]);
    FakeWebSocket.latest.accept();
    expect(loader.fetches).toHaveLength(5);
    loader.last.resolve(stored(2, 3, 4));
    await settle();
    expect(socket.getSnapshot().gapFill).toBe('idle');
    expect(sequences(socket)).toEqual([1, 2, 3, 4, 5]);
  });

  it('catches up on the last lines when the meeting ends while it is away', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    loader.last.resolve([]);
    await settle();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 1 }));
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 2 }));

    dropAndWait(RECONNECT_DELAYS_MS[0]);
    FakeWebSocket.latest.open();
    FakeWebSocket.latest.receive({
      type: 'error',
      code: 'meeting_ended',
      message: 'This meeting has already ended.',
      retryable: false,
    });
    expect(socket.getSnapshot().status).toBe('failed');
    expect(loader.last.after).toBe(2);
    loader.last.resolve(stored(3));
    await settle();

    expect(sequences(socket)).toEqual([1, 2, 3]);
  });

  it('checks for missed lines once more when the stream completes', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept('mock');
    loader.last.resolve([]);
    await settle();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 1 }));

    FakeWebSocket.latest.receive({ type: 'status', status: 'stream_complete' });
    expect(loader.last.after).toBe(1);
    loader.last.resolve(stored(2));
    await settle();

    expect(sequences(socket)).toEqual([1, 2]);
    expect(socket.getSnapshot().streamComplete).toBe(true);
  });

  it('aborts a fetch in flight on disconnect and ignores its answer, even if it comes anyway', async () => {
    const loader = manualLoader({ honorAbort: false });
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    const fetch = loader.last;

    socket.disconnect();
    expect(fetch.signal.aborted).toBe(true);
    fetch.resolve(stored(1, 2));
    await settle();

    expect(socket.getSnapshot()).toMatchObject({ status: 'idle', segments: [], gapFill: 'idle' });
  });

  it('ignores the rejection of a fetch it aborted on disconnect, scheduling no retry', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();

    socket.disconnect(); // the fetch is aborted, so it rejects
    await vi.advanceTimersByTimeAsync(60_000);

    expect(loader.fetches).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(socket.getSnapshot().gapFill).toBe('idle');
  });

  it('never retries a fetch once it has disconnected', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    loader.last.reject(new Error('Network Error'));
    await settle(); // a retry is scheduled

    socket.disconnect();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(loader.fetches).toHaveLength(1);
  });

  it('waits for a scheduled retry instead of fetching again in the meantime', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    const ws = FakeWebSocket.latest;
    ws.accept();
    loader.last.reject(new Error('Network Error'));
    await settle();

    ws.receive(transcriptFrame({ sequence: 3 })); // a gap, while the retry waits
    expect(loader.fetches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(GAP_FILL_RETRY_DELAYS_MS[0]);
    expect(loader.fetches.map((f) => f.after)).toEqual([0, 0]);
    loader.last.resolve(stored(1, 2, 3));
    await settle();

    expect(sequences(socket)).toEqual([1, 2, 3]);
    expect(loader.fetches).toHaveLength(2);
  });

  it('looks again when a new session starts while a fetch is in flight', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept(); // fetch 1, after 0

    dropAndWait(RECONNECT_DELAYS_MS[0]);
    FakeWebSocket.latest.accept(); // fetch 1 is still in flight
    expect(loader.fetches).toHaveLength(1);
    loader.fetches[0].resolve([]); // read before the lines below were stored
    await settle();

    // Nothing hints at a gap, but the new session may have missed lines: fetch again.
    expect(loader.fetches.map((f) => f.after)).toEqual([0, 0]);
    loader.last.resolve(stored(1, 2));
    await settle();
    expect(sequences(socket)).toEqual([1, 2]);
  });

  /** Fails the current fetch and every retry until the gap fill gives up. */
  async function failEveryAttempt(loader: ManualLoader): Promise<void> {
    for (const delayMs of GAP_FILL_RETRY_DELAYS_MS) {
      loader.last.reject(new Error('Network Error'));
      await settle();
      await vi.advanceTimersByTimeAsync(delayMs);
    }
    loader.last.reject(new Error('Network Error'));
    await settle();
  }

  it('gives a new session a new retry budget after the last one ran out', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    await failEveryAttempt(loader);
    expect(socket.getSnapshot().gapFill).toBe('failed');
    const firstBudget = 1 + GAP_FILL_RETRY_DELAYS_MS.length;
    expect(loader.fetches).toHaveLength(firstBudget);

    dropAndWait(RECONNECT_DELAYS_MS[0]);
    FakeWebSocket.latest.accept();
    loader.last.reject(new Error('Network Error'));
    await settle();

    expect(socket.getSnapshot().gapFill).toBe('filling'); // retrying, not given up
    await vi.advanceTimersByTimeAsync(GAP_FILL_RETRY_DELAYS_MS[0]);
    expect(loader.fetches).toHaveLength(firstBudget + 2);
  });

  it('starts a new retry budget when a new session begins during a failing fetch', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    for (const delayMs of GAP_FILL_RETRY_DELAYS_MS) {
      loader.last.reject(new Error('Network Error'));
      await settle();
      await vi.advanceTimersByTimeAsync(delayMs);
    }
    // The last retry is in flight when the socket reconnects.
    dropAndWait(RECONNECT_DELAYS_MS[0]);
    FakeWebSocket.latest.accept();
    expect(loader.fetches).toHaveLength(1 + GAP_FILL_RETRY_DELAYS_MS.length);

    loader.last.reject(new Error('Network Error'));
    await settle();
    expect(socket.getSnapshot().gapFill).toBe('filling');
    await vi.advanceTimersByTimeAsync(GAP_FILL_RETRY_DELAYS_MS[0]);
    expect(loader.fetches).toHaveLength(2 + GAP_FILL_RETRY_DELAYS_MS.length);
  });

  it('checks for missed lines when the user stops while the socket is down', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    loader.last.resolve([]);
    await settle();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 1 }));

    FakeWebSocket.latest.serverClose(1006);
    await socket.stop(); // ending the meeting while reconnecting
    expect(socket.getSnapshot().status).toBe('stopped');
    expect(loader.fetches.map((f) => f.after)).toEqual([0, 1]);
    loader.last.resolve(stored(2));
    await settle();

    expect(sequences(socket)).toEqual([1, 2]);
  });

  it('checks for missed lines when the server ends the session normally', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    loader.last.resolve([]);
    await settle();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 1 }));

    FakeWebSocket.latest.serverClose(1000);
    expect(socket.getSnapshot().status).toBe('stopped');
    expect(loader.fetches.map((f) => f.after)).toEqual([0, 1]);
    loader.last.resolve(stored(2));
    await settle();

    expect(sequences(socket)).toEqual([1, 2]);
  });

  it('treats a response that is not a list of finals as a failed fetch', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    const ws = FakeWebSocket.latest;
    ws.accept();
    loader.last.resolve([]);
    await settle();
    ws.receive(transcriptFrame({ sequence: 1 }));
    ws.receive(transcriptFrame({ sequence: 4 }));

    // A page from a misrouted proxy, then a list with a hole in it: neither settles anything.
    loader.last.resolve('<!doctype html><html></html>' as unknown as TranscriptSegment[]);
    await settle();
    expect(socket.getSnapshot().gapFill).toBe('filling');
    await vi.advanceTimersByTimeAsync(GAP_FILL_RETRY_DELAYS_MS[0]);
    expect(loader.last.after).toBe(1);
    loader.last.resolve([...stored(2), null] as unknown as TranscriptSegment[]);
    await settle();
    await vi.advanceTimersByTimeAsync(GAP_FILL_RETRY_DELAYS_MS[1]);
    expect(loader.last.after).toBe(1);

    loader.last.resolve(stored(2, 3));
    await settle();
    expect(sequences(socket)).toEqual([1, 2, 3, 4]);
    expect(socket.getSnapshot().gapFill).toBe('idle');
  });

  it('marks the lines it loads and counts each batch that adds any', async () => {
    const loader = manualLoader();
    const socket = connect(loader.load);
    FakeWebSocket.latest.accept();
    loader.last.resolve(stored(1, 2));
    await settle();
    FakeWebSocket.latest.receive(transcriptFrame({ sequence: 3 }));

    const { segments, lastFill } = socket.getSnapshot();
    expect(segments.map((s) => s.restored === true)).toEqual([true, true, false]);
    expect(lastFill).toEqual({ id: 1, lines: 2 });

    FakeWebSocket.latest.receive({ type: 'status', status: 'stream_complete' });
    loader.last.resolve(stored(3)); // nothing new
    await settle();
    expect(socket.getSnapshot().lastFill).toEqual({ id: 1, lines: 2 });
  });
});
