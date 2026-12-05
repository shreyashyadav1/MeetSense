import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportActionItems, isGitHubExportConfigured } from '../services/api';
import { apiError } from '../test/apiError';
import type { ActionItemExport } from '../types';
import { ActionItems } from './ActionItems';

vi.mock('../services/api', () => ({
  isGitHubExportConfigured: vi.fn(),
  exportActionItems: vi.fn(),
}));

const ITEMS = ['Alice drafts the release notes', 'Bob books the venue', 'Cara sends the budget'];
const STORAGE_KEY = 'meetsense.githubExportKey';

function issue(action_item: string, number: number, created = true) {
  return { action_item, number, url: `https://github.com/acme/roadmap/issues/${String(number)}`, created };
}

beforeEach(() => {
  vi.mocked(isGitHubExportConfigured).mockResolvedValue(true);
  vi.mocked(exportActionItems).mockReset();
  sessionStorage.clear();
});

afterEach(() => {
  sessionStorage.clear();
});

function renderItems(items: string[] = ITEMS) {
  render(<ActionItems meetingId="m1" items={items} />);
  return userEvent.setup();
}

describe('ActionItems', () => {
  it('shows a plain list without export controls when export is not configured', async () => {
    vi.mocked(isGitHubExportConfigured).mockResolvedValue(false);
    renderItems();

    expect(await screen.findByText('Bob books the venue')).toBeInTheDocument();
    // Let the health check settle before asserting nothing appeared.
    await vi.waitFor(() => expect(isGitHubExportConfigured).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /GitHub/ })).not.toBeInTheDocument();
  });

  it('hides the export when the health check fails', async () => {
    vi.mocked(isGitHubExportConfigured).mockRejectedValue(new Error('offline'));
    renderItems();

    await vi.waitFor(() => expect(isGitHubExportConfigured).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByText('Cara sends the budget')).toBeInTheDocument();
  });

  it('says so when there are no action items, without asking the server', () => {
    renderItems([]);
    expect(screen.getByText('No action items came up.')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('files the chosen items with the key and links the issues', async () => {
    const response: ActionItemExport = {
      repository: 'acme/roadmap',
      issues: [issue(ITEMS[0], 41), issue(ITEMS[2], 7, false)],
    };
    vi.mocked(exportActionItems).mockResolvedValue(response);
    const user = renderItems();

    const submit = await screen.findByRole('button', { name: 'File as GitHub issues' });
    expect(submit).toBeDisabled();

    // Chosen out of order; sent in list order.
    await user.click(screen.getByRole('checkbox', { name: ITEMS[2] }));
    await user.click(screen.getByRole('checkbox', { name: ITEMS[0] }));
    await user.type(screen.getByLabelText('Export key'), '  s3cret  ');
    await user.click(screen.getByRole('button', { name: 'File 2 as GitHub issues' }));

    expect(exportActionItems).toHaveBeenCalledWith('m1', [0, 2], 's3cret');
    expect(
      await screen.findByText('Filed 1 new issue and reused 1 already filed issue in acme/roadmap.'),
    ).toBeInTheDocument();

    const first = screen.getByRole('link', { name: 'Issue 41 (opens in a new tab)' });
    expect(first).toHaveAttribute('href', 'https://github.com/acme/roadmap/issues/41');
    expect(first).toHaveAttribute('target', '_blank');
    expect(first.closest('li')).toHaveTextContent(ITEMS[0]);
    const earlier = screen.getByRole('link', { name: 'Issue 7, filed earlier (opens in a new tab)' });
    expect(earlier.closest('li')).toHaveTextContent(ITEMS[2]);
    expect(within(screen.getByText(ITEMS[1]).closest('li')!).queryByRole('link')).toBeNull();

    // Choices clear, and the accepted key is kept for this tab.
    expect(screen.getAllByRole('checkbox').every((box) => !(box as HTMLInputElement).checked)).toBe(true);
    expect(screen.queryByLabelText('Export key')).not.toBeInTheDocument();
    expect(sessionStorage.getItem(STORAGE_KEY)).toBe('s3cret');
  });

  it('reuses the stored key without asking again', async () => {
    sessionStorage.setItem(STORAGE_KEY, 'kept');
    vi.mocked(exportActionItems).mockResolvedValue({
      repository: 'acme/roadmap',
      issues: [issue(ITEMS[1], 3)],
    });
    const user = renderItems();

    await user.click(await screen.findByRole('checkbox', { name: ITEMS[1] }));
    expect(screen.queryByLabelText('Export key')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'File 1 as GitHub issue' }));

    expect(exportActionItems).toHaveBeenCalledWith('m1', [1], 'kept');
    expect(await screen.findByText('Filed 1 new issue in acme/roadmap.')).toBeInTheDocument();
  });

  it('asks for the key before calling the server when none was entered', async () => {
    const user = renderItems();

    await user.click(await screen.findByRole('checkbox', { name: ITEMS[0] }));
    await user.click(screen.getByRole('button', { name: 'File 1 as GitHub issue' }));

    expect(exportActionItems).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter the export key to file issues.');
  });

  it('forgets a rejected key and asks for it again', async () => {
    sessionStorage.setItem(STORAGE_KEY, 'old-key');
    vi.mocked(exportActionItems).mockRejectedValueOnce(apiError(401, 'Invalid export key.'));
    const user = renderItems();

    await user.click(await screen.findByRole('checkbox', { name: ITEMS[0] }));
    await user.click(screen.getByRole('button', { name: 'File 1 as GitHub issue' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('export key wasn’t accepted');
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(screen.getByLabelText('Export key')).toHaveValue('');
    // The choice survives, so a corrected key can be sent straight away.
    expect(screen.getByRole('checkbox', { name: ITEMS[0] })).toBeChecked();
  });

  it.each([
    [502, 'GitHub did not accept the export.', 'won’t file any item twice'],
    [429, 'Rate limit exceeded: 5 per 1 minute', 'limited to 5 a minute'],
    [503, 'GitHub export is not configured on this server.', 'not configured on this server'],
    [404, 'No insights found for meeting.', 'No insights found for meeting.'],
  ])('explains a %i and keeps the key and the choice', async (status, detail, message) => {
    sessionStorage.setItem(STORAGE_KEY, 'good-key');
    vi.mocked(exportActionItems).mockRejectedValueOnce(apiError(status, detail));
    const user = renderItems();

    await user.click(await screen.findByRole('checkbox', { name: ITEMS[1] }));
    await user.click(screen.getByRole('button', { name: 'File 1 as GitHub issue' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(sessionStorage.getItem(STORAGE_KEY)).toBe('good-key');
    expect(screen.getByRole('checkbox', { name: ITEMS[1] })).toBeChecked();
  });

  it('locks the form while an export is in flight', async () => {
    sessionStorage.setItem(STORAGE_KEY, 'k');
    let finish: (value: ActionItemExport) => void = () => {};
    vi.mocked(exportActionItems).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const user = renderItems();

    await user.click(await screen.findByRole('checkbox', { name: ITEMS[0] }));
    await user.click(screen.getByRole('button', { name: 'File 1 as GitHub issue' }));

    expect(screen.getByRole('button', { name: 'File 1 as GitHub issue' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: ITEMS[1] })).toBeDisabled();
    finish({ repository: 'acme/roadmap', issues: [issue(ITEMS[0], 9)] });
    expect(await screen.findByRole('link', { name: 'Issue 9 (opens in a new tab)' })).toBeInTheDocument();
    expect(exportActionItems).toHaveBeenCalledTimes(1);
  });
});
