import axios from 'axios';
import { apiConfig } from '../config';
import type { Meeting, TranscriptSegment, MeetingInsights } from '../types';

export const apiClient = axios.create({
  baseURL: apiConfig.apiBaseUrl,
  timeout: 30_000,
  headers: {
    'Content-Type': 'application/json',
  },
});

const meetingPath = (id: string) => `/api/meetings/${encodeURIComponent(id)}`;

export async function createMeeting(title: string): Promise<Meeting> {
  const response = await apiClient.post<Meeting>('/api/meetings', { title });
  return response.data;
}

export async function listMeetings(): Promise<Meeting[]> {
  const response = await apiClient.get<Meeting[]>('/api/meetings');
  return response.data;
}

export async function getMeeting(id: string): Promise<Meeting> {
  const response = await apiClient.get<Meeting>(meetingPath(id));
  return response.data;
}

export async function endMeeting(id: string): Promise<Meeting> {
  const response = await apiClient.post<Meeting>(`${meetingPath(id)}/end`);
  return response.data;
}

/** The stored final segments in sequence order; `afterSequence` keeps only those numbered above it. */
export async function getTranscript(
  id: string,
  { afterSequence, signal }: { afterSequence?: number; signal?: AbortSignal } = {},
): Promise<TranscriptSegment[]> {
  const response = await apiClient.get<TranscriptSegment[]>(`${meetingPath(id)}/transcript`, {
    params: afterSequence === undefined ? undefined : { after_sequence: afterSequence },
    signal,
  });
  return response.data;
}

/** Generates insights; `force` regenerates them even if saved ones exist. */
export async function summarizeMeeting(
  id: string,
  { force = false }: { force?: boolean } = {},
): Promise<MeetingInsights> {
  const response = await apiClient.post<MeetingInsights>(`${meetingPath(id)}/summarize`, undefined, {
    params: force ? { force: true } : undefined,
  });
  return response.data;
}

/**
 * Saved insights, or 'generating' while the server is still producing them
 * (HTTP 202, e.g. right after the meeting ends). No insights at all is a 404.
 */
export async function getInsights(id: string): Promise<MeetingInsights | 'generating'> {
  const response = await apiClient.get<MeetingInsights>(`${meetingPath(id)}/insights`);
  return response.status === 202 ? 'generating' : response.data;
}
