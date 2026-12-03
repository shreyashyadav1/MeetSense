import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import {
  createMeeting,
  endMeeting,
  getInsights,
  getMeeting,
  getTranscript,
  listMeetings,
} from './services/api';
import { apiError } from './test/apiError';
import { FakeWebSocket } from './test/fakeWebSocket';
import type { Meeting } from './types';

vi.mock('./services/api', () => ({
  listMeetings: vi.fn(),
  createMeeting: vi.fn(),
  getMeeting: vi.fn(),
  endMeeting: vi.fn(),
  getTranscript: vi.fn(),
  getInsights: vi.fn(),
  summarizeMeeting: vi.fn(),
}));

// The offline banner has its own tests; here the server is always reachable.
vi.mock('./hooks/useApiHealth', () => ({ useApiHealth: () => false }));

const LIVE: Meeting = {
  id: 'm1',
  title: 'Design review',
  status: 'active',
  started_at: '2026-12-02T15:00:00+00:00',
  ended_at: null,
};

const SAVED: Meeting = {
  id: 'm2',
  title: 'Weekly sync',
  status: 'ended',
  started_at: '2026-12-01T15:00:00+00:00',
  ended_at: '2026-12-01T15:30:00+00:00',
};

/** The fake server's meetings by id. Ending a meeting updates its entry. */
let meetings: Record<string, Meeting>;

beforeEach(() => {
  FakeWebSocket.install();
  meetings = { m1: { ...LIVE }, m2: { ...SAVED } };
  vi.mocked(listMeetings).mockImplementation(() => Promise.resolve(Object.values(meetings)));
  vi.mocked(getMeeting).mockImplementation((id) =>
    Object.hasOwn(meetings, id)
      ? Promise.resolve(meetings[id])
      : Promise.reject(apiError(404, 'Meeting not found')),
  );
  vi.mocked(endMeeting).mockImplementation((id) => {
    meetings[id] = { ...meetings[id], status: 'ended', ended_at: '2026-12-02T15:45:00+00:00' };
    return Promise.resolve(meetings[id]);
  });
  vi.mocked(getTranscript).mockResolvedValue([]);
  vi.mocked(getInsights).mockRejectedValue(apiError(404, 'No insights found.'));
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

/** Starts the app at `path`, as opening a bookmark or a shared link would. */
function openApp(path: string) {
  window.history.pushState(null, '', path);
  const user = userEvent.setup();
  render(<App />);
  return user;
}

const findPageHeading = (name: string) => screen.findByRole('heading', { level: 1, name });
const mainNav = () => within(screen.getByRole('navigation', { name: 'Main' }));

/** A saved meeting's page has finished loading once its insights panel offers to generate. */
const meetingPageLoaded = () => screen.findByRole('button', { name: 'Generate insights' });

describe('Routes', () => {
  it('shows the meeting list at /', async () => {
    openApp('/');

    expect(await findPageHeading('Meetings')).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: /Weekly sync/ })).toBeInTheDocument();
  });

  it('opens the live room at /meeting/:id/live', async () => {
    openApp('/meeting/m1/live');

    expect(await findPageHeading('Design review')).toBeInTheDocument();
    expect(getMeeting).toHaveBeenCalledWith('m1');
    expect(screen.getByRole('button', { name: 'End meeting' })).toBeInTheDocument();
    expect(FakeWebSocket.latest.url).toMatch(/\/ws\/meetings\/m1\/stream$/);
  });

  it('opens the saved meeting at /meeting/:id', async () => {
    openApp('/meeting/m2');

    expect(await findPageHeading('Weekly sync')).toBeInTheDocument();
    expect(getMeeting).toHaveBeenCalledWith('m2');
    expect(getTranscript).toHaveBeenCalledWith('m2');
    expect(screen.getByRole('heading', { level: 2, name: 'Transcript' })).toBeInTheDocument();
    await meetingPageLoaded();
    // Only the live room opens a stream.
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it.each(['/no-such-page', '/meeting', '/meeting/m1/live/extra', '/meetings/m1'])(
    'redirects %s to the meeting list, replacing it in the history',
    async (path) => {
      window.history.pushState(null, '', path);
      // Counted before the first render, which is when the redirect happens.
      const entries = window.history.length;
      render(<App />);

      expect(await findPageHeading('Meetings')).toBeInTheDocument();
      expect(window.location.pathname).toBe('/');
      expect(window.history.length).toBe(entries);
      expect(await screen.findByRole('link', { name: /Weekly sync/ })).toBeInTheDocument();
    },
  );
});

describe('Main navigation', () => {
  it('marks Meetings as the current page on the meeting list', async () => {
    openApp('/');
    await findPageHeading('Meetings');

    const meetingsLink = mainNav().getByRole('link', { name: 'Meetings' });
    expect(meetingsLink).toHaveAttribute('href', '/');
    expect(meetingsLink).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'MeetSense' })).toHaveAttribute('href', '/');

    const liveLink = await mainNav().findByRole('link', { name: 'Live meeting' });
    expect(liveLink).toHaveAttribute('href', '/meeting/m1/live');
    expect(liveLink).not.toHaveAttribute('aria-current');
  });

  it('marks Live meeting as the current page in the live room', async () => {
    openApp('/meeting/m1/live');
    await findPageHeading('Design review');

    expect(mainNav().getByRole('link', { name: 'Live meeting' })).toHaveAttribute('aria-current', 'page');
    expect(mainNav().getByRole('link', { name: 'Meetings' })).not.toHaveAttribute('aria-current');
  });

  it('links the live room from a running meeting’s page without marking either link', async () => {
    openApp('/meeting/m1');
    await findPageHeading('Design review');

    const liveLink = mainNav().getByRole('link', { name: 'Live meeting' });
    expect(liveLink).toHaveAttribute('href', '/meeting/m1/live');
    expect(liveLink).not.toHaveAttribute('aria-current');
    expect(mainNav().getByRole('link', { name: 'Meetings' })).not.toHaveAttribute('aria-current');
    await meetingPageLoaded();
  });

  it('has no live link on the page of a meeting that has ended', async () => {
    openApp('/meeting/m2');
    await findPageHeading('Weekly sync');

    expect(mainNav().queryByRole('link', { name: 'Live meeting' })).not.toBeInTheDocument();
    await meetingPageLoaded();
  });

  it('moves between the meeting list and the live room', async () => {
    const user = openApp('/');

    await user.click(await mainNav().findByRole('link', { name: 'Live meeting' }));
    expect(await findPageHeading('Design review')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/meeting/m1/live');

    await user.click(mainNav().getByRole('link', { name: 'Meetings' }));
    expect(await findPageHeading('Meetings')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
  });
});

describe('Moving between pages', () => {
  it('goes from the list to the live room, then to the saved meeting once it ends', async () => {
    const user = openApp('/');

    const row = await screen.findByRole('link', { name: /Design review/ });
    expect(row).toHaveAttribute('href', '/meeting/m1/live');
    await user.click(row);
    expect(await findPageHeading('Design review')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/meeting/m1/live');

    const ws = FakeWebSocket.latest;
    act(() => ws.accept());
    await user.click(screen.getByRole('button', { name: 'End meeting' }));
    await user.click(screen.getByRole('button', { name: 'End and save' }));
    act(() => ws.receive({ type: 'status', status: 'stopped' }));

    expect(await screen.findByRole('heading', { level: 2, name: 'Transcript' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/meeting/m1');
    expect(endMeeting).toHaveBeenCalledWith('m1');
    expect(screen.getByRole('heading', { level: 1, name: 'Design review' })).toBeInTheDocument();
    expect(mainNav().queryByRole('link', { name: 'Live meeting' })).not.toBeInTheDocument();
    await meetingPageLoaded();

    await user.click(screen.getByRole('link', { name: 'All meetings' }));
    expect(await findPageHeading('Meetings')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
  });

  it('opens a saved meeting from the list, and Back returns to the list', async () => {
    const user = openApp('/');

    const row = await screen.findByRole('link', { name: /Weekly sync/ });
    expect(row).toHaveAttribute('href', '/meeting/m2');
    await user.click(row);
    expect(await findPageHeading('Weekly sync')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/meeting/m2');
    await meetingPageLoaded();

    window.history.back();

    expect(await findPageHeading('Meetings')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
    expect(await screen.findByRole('link', { name: /Weekly sync/ })).toBeInTheDocument();
  });

  it('opens the live room of a meeting started from the list', async () => {
    const started: Meeting = { ...LIVE, id: 'm3', title: 'Retro' };
    vi.mocked(createMeeting).mockImplementation(() => {
      meetings.m3 = started;
      return Promise.resolve(started);
    });
    const user = openApp('/');

    await user.click(await screen.findByRole('button', { name: 'New meeting' }));
    await user.type(screen.getByLabelText('Meeting title'), 'Retro');
    await user.click(screen.getByRole('button', { name: 'Start meeting' }));

    expect(await findPageHeading('Retro')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/meeting/m3/live');
    expect(getMeeting).toHaveBeenCalledWith('m3');
  });

  it('links back to the list from the live room of a meeting that does not exist', async () => {
    const user = openApp('/meeting/missing/live');

    expect(await findPageHeading('Couldn’t open this meeting')).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Back to meetings' }));

    expect(await findPageHeading('Meetings')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
    expect(await screen.findByRole('link', { name: /Weekly sync/ })).toBeInTheDocument();
  });

  it('links the live room to the saved meeting once the meeting has ended elsewhere', async () => {
    const user = openApp('/meeting/m1/live');
    await findPageHeading('Design review');

    meetings.m1 = { ...LIVE, status: 'ended', ended_at: '2026-12-02T15:45:00+00:00' };
    act(() => {
      FakeWebSocket.latest.open();
      FakeWebSocket.latest.receive({
        type: 'error',
        code: 'meeting_ended',
        message: 'This meeting has ended.',
        retryable: false,
      });
    });
    await user.click(screen.getByRole('link', { name: 'View meeting' }));

    expect(await screen.findByRole('heading', { level: 2, name: 'Transcript' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/meeting/m1');
    await meetingPageLoaded();
  });
});
