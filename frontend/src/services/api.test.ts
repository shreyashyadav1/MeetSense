import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  apiClient,
  exportActionItems,
  getInsights,
  getTranscript,
  isGitHubExportConfigured,
  summarizeMeeting,
} from './api';

let requests: InternalAxiosRequestConfig[];
const originalAdapter = apiClient.defaults.adapter;

beforeEach(() => {
  requests = [];
  const adapter: AxiosAdapter = (config) => {
    requests.push(config);
    return Promise.resolve({ data: {}, status: 200, statusText: 'OK', headers: {}, config });
  };
  apiClient.defaults.adapter = adapter;
});

afterEach(() => {
  apiClient.defaults.adapter = originalAdapter;
});

describe('summarizeMeeting', () => {
  it('posts to the summarize endpoint', async () => {
    await summarizeMeeting('meeting-1');
    expect(requests[0]).toMatchObject({ method: 'post', url: '/api/meetings/meeting-1/summarize' });
    expect(apiClient.getUri(requests[0])).not.toContain('force');
  });

  it('asks the server to regenerate with force=true', async () => {
    await summarizeMeeting('meeting-1', { force: true });
    expect(apiClient.getUri(requests[0])).toMatch(/\/api\/meetings\/meeting-1\/summarize\?force=true$/);
  });
});

describe('getTranscript', () => {
  it('fetches the whole stored transcript by default', async () => {
    await getTranscript('meeting-1');
    expect(apiClient.getUri(requests[0])).toMatch(/\/api\/meetings\/meeting-1\/transcript$/);
  });

  it('asks only for the finals after a sequence, and passes the abort signal on', async () => {
    const controller = new AbortController();
    await getTranscript('meeting-1', { afterSequence: 12, signal: controller.signal });
    expect(apiClient.getUri(requests[0])).toMatch(/\/transcript\?after_sequence=12$/);
    expect(requests[0].signal).toBe(controller.signal);
  });
});

describe('getInsights', () => {
  it('reports a 202 as still generating', async () => {
    apiClient.defaults.adapter = (config) =>
      Promise.resolve({
        data: { status: 'generating' },
        status: 202,
        statusText: 'Accepted',
        headers: {},
        config,
      });
    await expect(getInsights('meeting-1')).resolves.toBe('generating');
  });

  it('returns the saved insights on a 200', async () => {
    const saved = { id: 'i1', summary: 'Done.' };
    apiClient.defaults.adapter = (config) =>
      Promise.resolve({ data: saved, status: 200, statusText: 'OK', headers: {}, config });
    await expect(getInsights('meeting-1')).resolves.toEqual(saved);
  });
});

describe('exportActionItems', () => {
  it('posts the chosen indexes with the export key header', async () => {
    await exportActionItems('meeting 1', [2, 0], 'k3y');
    expect(requests[0]).toMatchObject({
      method: 'post',
      url: '/api/meetings/meeting%201/action-items/github-issues',
      data: JSON.stringify({ items: [2, 0] }),
    });
    expect(requests[0].headers.get('X-Export-Key')).toBe('k3y');
  });
});

describe('isGitHubExportConfigured', () => {
  function healthReturns(data: unknown) {
    apiClient.defaults.adapter = (config) => {
      requests.push(config);
      return Promise.resolve({ data, status: 200, statusText: 'OK', headers: {}, config });
    };
  }

  it('reads the github_export field of /health', async () => {
    healthReturns({ github_export: 'configured' });
    await expect(isGitHubExportConfigured()).resolves.toBe(true);
    expect(requests[0]).toMatchObject({ method: 'get', url: '/health' });
  });

  it.each([{ github_export: 'not_configured' }, {}])(
    'is false for %j (including servers older than the field)',
    async (data) => {
      healthReturns(data);
      await expect(isGitHubExportConfigured()).resolves.toBe(false);
    },
  );
});
