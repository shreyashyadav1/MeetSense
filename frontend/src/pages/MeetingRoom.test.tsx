import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endMeeting, getMeeting, getTranscript } from '../services/api';
import { GAP_FILL_RETRY_DELAYS_MS, RECONNECT_DELAYS_MS } from '../services/websocket';
import { FakeWebSocket, transcriptFrame } from '../test/fakeWebSocket';
import type { Meeting } from '../types';
import { MeetingRoom } from './MeetingRoom';

vi.mock('../services/api', () => ({
  getMeeting: vi.fn(),
  endMeeting: vi.fn(),
  getTranscript: vi.fn(),
}));

const meeting: Meeting = {
  id: 'm1',
  title: 'Design review',
  status: 'active',
  started_at: '2026-09-23T10:00:00+00:00',
  ended_at: null,
};

const DEMO_BADGE = 'Demo mode';
const DEMO_EXPLANATION = /plays a scripted sample meeting\. Your microphone isn’t transcribed/;

const GAP_FILL_FAILED = /Some earlier lines couldn’t be loaded here\. The meeting page has the full transcript\./;

beforeEach(() => {
  FakeWebSocket.install();
  vi.mocked(getMeeting).mockResolvedValue(meeting);
  vi.mocked(endMeeting).mockResolvedValue({ ...meeting, status: 'ended' });
  vi.mocked(getTranscript).mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

async function renderRoom() {
  render(
    <MemoryRouter initialEntries={['/meeting/m1/live']}>
      <Routes>
        <Route path="/meeting/:id/live" element={<MeetingRoom />} />
        <Route path="/meeting/:id" element={<p>Meeting details</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: 'Design review' });
  return FakeWebSocket.latest;
}

describe('MeetingRoom', () => {
  it('shows the demo-mode badge when the server streams a simulated transcript', async () => {
    const ws = await renderRoom();
    expect(screen.queryByText(DEMO_BADGE)).not.toBeInTheDocument();
    expect(screen.queryByText(DEMO_EXPLANATION)).not.toBeInTheDocument();

    act(() => {
      ws.accept('mock');
      ws.receive(transcriptFrame({ speaker: 'Alice', text: 'Good morning everyone.' }));
    });

    expect(screen.getByText(DEMO_BADGE)).toBeInTheDocument();
    expect(screen.getByText(DEMO_EXPLANATION)).toBeInTheDocument();
    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(screen.getByText('Good morning everyone.')).toBeInTheDocument();
  });

  it('does not show the badge for real transcription', async () => {
    const ws = await renderRoom();
    act(() => ws.accept('deepgram'));

    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(screen.queryByText(DEMO_BADGE)).not.toBeInTheDocument();
    expect(screen.queryByText(DEMO_EXPLANATION)).not.toBeInTheDocument();
  });

  it('shows the server error and a Reconnect button once the stream gives up', async () => {
    const ws = await renderRoom();
    act(() => {
      ws.accept();
      ws.receive({
        type: 'error',
        code: 'session_time_limit',
        message: 'Live sessions are limited to 15 minutes.',
        retryable: false,
      });
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Live sessions are limited to 15 minutes.');
    expect(screen.getByText('Disconnected')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(screen.getByText('Connecting…')).toBeInTheDocument();
  });

  it('shows lines missed while reconnecting once they are loaded', async () => {
    const ws = await renderRoom();
    act(() => {
      ws.accept('mock');
      ws.receive(transcriptFrame({ sequence: 1, speaker: 'Alice', text: 'Before the drop.' }));
    });
    vi.mocked(getTranscript).mockResolvedValue([
      {
        id: 'segment-2',
        meeting_id: 'm1',
        speaker: 'Bob',
        text: 'While you were away.',
        timestamp: 4,
        confidence: 0.9,
        is_final: true,
        sequence: 2,
      },
    ]);

    vi.useFakeTimers();
    act(() => ws.serverClose(1006));
    await act(() => vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]));
    act(() => {
      FakeWebSocket.latest.accept('mock');
      FakeWebSocket.latest.receive(transcriptFrame({ sequence: 3, speaker: 'Alice', text: 'Back.' }));
    });
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(getTranscript).toHaveBeenLastCalledWith('m1', {
      afterSequence: 1,
      signal: expect.any(AbortSignal),
    });
    const lines = ['Before the drop.', 'While you were away.', 'Back.'].map((text) => screen.getByText(text));
    expect(lines[0].compareDocumentPosition(lines[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lines[1].compareDocumentPosition(lines[2]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(GAP_FILL_FAILED)).not.toBeInTheDocument();
  });

  it('shows a quiet note when missed lines cannot be loaded', async () => {
    vi.mocked(getTranscript).mockRejectedValue(new Error('Network Error'));
    const ws = await renderRoom();

    vi.useFakeTimers();
    act(() => ws.accept('mock'));
    const retries = GAP_FILL_RETRY_DELAYS_MS.reduce((total, delayMs) => total + delayMs, 0);
    await act(() => vi.advanceTimersByTimeAsync(retries));

    expect(getTranscript).toHaveBeenCalledTimes(1 + GAP_FILL_RETRY_DELAYS_MS.length);
    expect(screen.getByText(GAP_FILL_FAILED)).toHaveAttribute('role', 'status');
    expect(screen.getByText('Live')).toBeInTheDocument();
  });

  it('asks before ending, and keeps the meeting going if the user changes their mind', async () => {
    const ws = await renderRoom();
    act(() => ws.accept());

    await userEvent.click(screen.getByRole('button', { name: 'End meeting' }));
    expect(screen.getByRole('button', { name: 'End and save' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Keep going' }));

    expect(ws.sentMessages).not.toContainEqual({ type: 'stop' });
    expect(endMeeting).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'End meeting' })).toBeInTheDocument();
  });

  it('sends stop and waits for the flush before ending the meeting', async () => {
    const ws = await renderRoom();
    act(() => ws.accept());

    await userEvent.click(screen.getByRole('button', { name: 'End meeting' }));
    expect(ws.sentMessages).not.toContainEqual({ type: 'stop' });
    await userEvent.click(screen.getByRole('button', { name: 'End and save' }));
    expect(ws.sentMessages).toContainEqual({ type: 'stop' });
    expect(endMeeting).not.toHaveBeenCalled();

    act(() => ws.receive({ type: 'status', status: 'stopped' }));

    await waitFor(() => expect(endMeeting).toHaveBeenCalledWith('m1'));
    expect(await screen.findByText('Meeting details')).toBeInTheDocument();
  });
});
