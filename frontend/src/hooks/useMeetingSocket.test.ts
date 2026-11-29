import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTranscript } from '../services/api';
import { apiHealthMonitor } from '../services/apiHealth';
import { FakeWebSocket, transcriptFrame } from '../test/fakeWebSocket';
import { useMeetingSocket } from './useMeetingSocket';

vi.mock('../services/apiHealth', () => ({
  apiHealthMonitor: { checkNow: vi.fn() },
}));

vi.mock('../services/api', () => ({
  getTranscript: vi.fn(),
}));

beforeEach(() => {
  FakeWebSocket.install();
  vi.mocked(apiHealthMonitor.checkNow).mockClear();
  vi.mocked(getTranscript).mockResolvedValue([]);
});

describe('useMeetingSocket', () => {
  it('connects on mount, mirrors the stream state and disconnects on unmount', () => {
    const { result, unmount } = renderHook(() => useMeetingSocket('meeting-1'));
    const ws = FakeWebSocket.latest;
    expect(ws.url).toMatch(/\/ws\/meetings\/meeting-1\/stream$/);
    expect(result.current.status).toBe('connecting');

    act(() => {
      ws.accept('deepgram');
      ws.receive(transcriptFrame({ sequence: 1, text: 'Hi there.' }));
    });
    expect(result.current).toMatchObject({ status: 'connected', mode: 'deepgram', sessionId: 1 });
    expect(result.current.segments.map((s) => s.text)).toEqual(['Hi there.']);

    unmount();
    expect(ws.closedByClient).toBe(1000);
  });

  it('fills gaps from the meeting’s stored transcript', async () => {
    vi.mocked(getTranscript).mockResolvedValue([
      {
        id: 'seg-1',
        meeting_id: 'meeting-1',
        speaker: 'Alice',
        text: 'Said before joining.',
        timestamp: 0.5,
        confidence: 0.9,
        is_final: true,
        sequence: 1,
      },
    ]);
    const { result } = renderHook(() => useMeetingSocket('meeting-1'));
    act(() => FakeWebSocket.latest.accept('mock'));

    expect(getTranscript).toHaveBeenCalledWith('meeting-1', {
      afterSequence: 0,
      signal: expect.any(AbortSignal),
    });
    await waitFor(() => expect(result.current.gapFill).toBe('idle'));
    act(() => FakeWebSocket.latest.receive(transcriptFrame({ sequence: 2, text: 'Said live.' })));
    expect(result.current.segments.map((s) => s.text)).toEqual(['Said before joining.', 'Said live.']);
  });

  it('starts a fresh stream when the meeting changes', () => {
    const { result, rerender } = renderHook(({ id }) => useMeetingSocket(id), {
      initialProps: { id: 'meeting-1' },
    });
    act(() => {
      FakeWebSocket.latest.accept();
      FakeWebSocket.latest.receive(transcriptFrame({ sequence: 1 }));
    });
    const first = FakeWebSocket.latest;

    rerender({ id: 'meeting-2' });
    expect(first.closedByClient).toBe(1000);
    expect(FakeWebSocket.latest.url).toMatch(/meeting-2/);
    expect(result.current.segments).toEqual([]);
  });

  it('rechecks API health immediately when the stream disconnects unexpectedly', () => {
    const { result } = renderHook(() => useMeetingSocket('meeting-1'));
    act(() => {
      FakeWebSocket.latest.accept();
    });
    expect(apiHealthMonitor.checkNow).not.toHaveBeenCalled();

    act(() => {
      FakeWebSocket.latest.serverClose(1006);
    });

    expect(result.current.status).toBe('reconnecting');
    expect(apiHealthMonitor.checkNow).toHaveBeenCalledTimes(1);
  });
});
