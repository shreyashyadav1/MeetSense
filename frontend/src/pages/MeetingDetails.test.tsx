import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getInsights, getMeeting, getTranscript } from '../services/api';
import { apiError } from '../test/apiError';
import type { Meeting, TranscriptSegment } from '../types';
import { MeetingDetails } from './MeetingDetails';

vi.mock('../services/api', () => ({
  getMeeting: vi.fn(),
  getTranscript: vi.fn(),
  getInsights: vi.fn(),
  summarizeMeeting: vi.fn(),
}));

// The offline banner has its own tests; here the server is always reachable.
vi.mock('../hooks/useApiHealth', () => ({ useApiHealth: () => false }));

const meeting: Meeting = {
  id: 'm1',
  title: 'Weekly sync',
  status: 'ended',
  started_at: '2026-12-01T15:00:00+00:00',
  ended_at: '2026-12-01T15:30:00+00:00',
};

function line(sequence: number, speaker: string, text: string): TranscriptSegment {
  return {
    id: `segment-${String(sequence)}`,
    meeting_id: 'm1',
    speaker,
    text,
    timestamp: sequence * 4,
    confidence: 0.9,
    is_final: true,
    sequence,
  };
}

const transcript = [
  line(1, 'Speaker 1', 'Can we lock the launch date before Friday?'),
  line(2, 'Speaker 2', 'Yes, I’ll confirm with design tomorrow.'),
];

beforeEach(() => {
  vi.mocked(getMeeting).mockResolvedValue(meeting);
  vi.mocked(getTranscript).mockResolvedValue(transcript);
  vi.mocked(getInsights).mockRejectedValue(apiError(404, 'No insights found.'));
});

function renderDetails(path = '/meeting/m1') {
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<p>Meeting list</p>} />
        <Route path="/meeting/:id" element={<MeetingDetails />} />
        <Route path="/meeting/:id/live" element={<p>Live room</p>} />
      </Routes>
    </MemoryRouter>,
  );
  return user;
}

describe('MeetingDetails', () => {
  it('shows the meeting named in the URL with its facts, transcript and insights', async () => {
    renderDetails();
    expect(screen.getByRole('status')).toHaveTextContent('Loading the meeting…');

    expect(await screen.findByRole('heading', { level: 1, name: 'Weekly sync' })).toBeInTheDocument();
    expect(getMeeting).toHaveBeenCalledWith('m1');
    expect(getTranscript).toHaveBeenCalledWith('m1');
    expect(document.title).toBe('Weekly sync – MeetSense');

    const facts = screen.getByRole('complementary', { name: 'About this meeting' });
    expect(within(facts).getByText('30m 0s')).toBeInTheDocument();
    expect(within(facts).getByText('2 lines')).toBeInTheDocument();
    expect(within(facts).getByRole('heading', { name: 'Speakers' })).toBeInTheDocument();
    expect(within(facts).queryByRole('link', { name: 'Open the live meeting' })).not.toBeInTheDocument();

    expect(screen.getByText('Can we lock the launch date before Friday?')).toBeInTheDocument();
    expect(screen.getByText('Yes, I’ll confirm with design tomorrow.')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Generate insights' })).toBeEnabled();
  });

  it('links back to the meeting list', async () => {
    const user = renderDetails();

    const back = await screen.findByRole('link', { name: 'All meetings' });
    expect(back).toHaveAttribute('href', '/');
    await screen.findByRole('button', { name: 'Generate insights' });
    await user.click(back);

    expect(await screen.findByText('Meeting list')).toBeInTheDocument();
  });

  it('links to the live room while the meeting is still running', async () => {
    vi.mocked(getMeeting).mockResolvedValue({ ...meeting, status: 'active', ended_at: null });
    const user = renderDetails();

    const open = await screen.findByRole('link', { name: 'Open the live meeting' });
    expect(open).toHaveAttribute('href', '/meeting/m1/live');
    expect(screen.getByText('Still in progress')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Generate insights' })).toBeDisabled();
    expect(screen.getByText('End the meeting first to generate insights.')).toBeInTheDocument();
    await user.click(open);

    expect(await screen.findByText('Live room')).toBeInTheDocument();
  });

  it('says when nothing was transcribed', async () => {
    vi.mocked(getTranscript).mockResolvedValue([]);
    renderDetails();

    expect(await screen.findByText('Nothing was transcribed in this meeting.')).toBeInTheDocument();
    expect(screen.getByText('0 lines')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Speakers' })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Generate insights' })).toBeDisabled();
    expect(screen.getByText('This meeting has no transcript to summarize.')).toBeInTheDocument();
  });

  it.each([
    [apiError(404, 'Meeting not found'), 'This meeting doesn’t exist. It may have been opened from an old link.'],
    [apiError(500), 'The meeting didn’t load. Check your connection and try again.'],
  ])('explains a meeting that cannot be loaded and links back to the list (%#)', async (error, message) => {
    vi.mocked(getMeeting).mockRejectedValue(error);
    const user = renderDetails('/meeting/missing');

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Couldn’t open this meeting' }),
    ).toBeInTheDocument();
    expect(getMeeting).toHaveBeenCalledWith('missing');
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(document.title).toBe('Meeting – MeetSense');

    const back = screen.getByRole('link', { name: 'Back to meetings' });
    expect(back).toHaveAttribute('href', '/');
    await user.click(back);
    expect(await screen.findByText('Meeting list')).toBeInTheDocument();
  });
});
