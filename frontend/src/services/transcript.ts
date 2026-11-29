import type { LiveSegment, TranscriptSegment } from '../types';

export interface TranscriptState {
  /** Final segments in sequence order. */
  readonly segments: readonly LiveSegment[];
  /** The utterance currently being transcribed, if any. */
  readonly interim: LiveSegment | null;
}

export const EMPTY_TRANSCRIPT: TranscriptState = { segments: [], interim: null };

/**
 * Folds a live segment into the transcript.
 *
 * Sequence numbers are monotonic per meeting, even across reconnects, so they
 * decide ordering, drop finals that were already received (replays after a
 * reconnect) and discard interim results that a newer segment has superseded.
 * Returns `state` itself when the segment changes nothing.
 */
export function applySegment(state: TranscriptState, segment: LiveSegment): TranscriptState {
  const { segments, interim } = state;

  if (!segment.is_final) {
    const lastFinal = segments.at(-1)?.sequence ?? -Infinity;
    const superseded =
      segment.sequence <= lastFinal || (interim !== null && segment.sequence < interim.sequence);
    return superseded ? state : { segments, interim: segment };
  }

  if (segments.some((s) => s.sequence === segment.sequence || s.id === segment.id)) {
    return state;
  }

  // Segments almost always arrive in order, so search from the end.
  let index = segments.length;
  while (index > 0 && segments[index - 1].sequence > segment.sequence) index -= 1;

  return {
    segments: [...segments.slice(0, index), segment, ...segments.slice(index)],
    interim: interim !== null && interim.sequence <= segment.sequence ? null : interim,
  };
}

const finiteOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

/**
 * A final segment from the stored transcript (REST) in the live stream's
 * shape, marked as restored, or null if it isn't one.
 */
export function storedFinal(item: unknown): LiveSegment | null {
  if (typeof item !== 'object' || item === null) return null;
  const segment = item as Partial<Record<keyof TranscriptSegment, unknown>>;
  const { id, text, sequence } = segment;
  if (typeof id !== 'string' || typeof text !== 'string') return null;
  if (typeof sequence !== 'number' || !Number.isInteger(sequence) || segment.is_final === false) {
    return null;
  }
  return {
    id,
    meeting_id: typeof segment.meeting_id === 'string' ? segment.meeting_id : '',
    speaker: typeof segment.speaker === 'string' ? segment.speaker : '',
    text,
    timestamp: finiteOr(segment.timestamp, 0),
    confidence: finiteOr(segment.confidence, 0),
    is_final: true,
    sequence,
    restored: true,
  };
}

/**
 * The finals in a stored-transcript response, in sequence order, or null if
 * the response isn't a list of them (say, an HTML page or a null item), so the
 * caller treats it as a failed fetch instead of settling on it.
 */
export function parseStoredFinals(response: unknown): LiveSegment[] | null {
  if (!Array.isArray(response)) return null;
  const finals: LiveSegment[] = [];
  for (const item of response) {
    const segment = storedFinal(item);
    if (segment === null) return null;
    finals.push(segment);
  }
  return finals.sort((a, b) => a.sequence - b.sequence);
}

/**
 * Merges finals in sequence order (a batch from the stored transcript) into
 * the transcript in one pass over both lists, dropping those it already has by
 * sequence or id. An interim result is cleared if a merged final reaches its
 * number, as in applySegment. Returns `state` itself when nothing is new.
 */
export function mergeFinals(state: TranscriptState, finals: readonly LiveSegment[]): TranscriptState {
  const { segments, interim } = state;
  const ids = new Set(segments.map((s) => s.id));
  const merged: LiveSegment[] = [];
  let highestAdded: number | null = null;
  let index = 0;
  for (const final of finals) {
    while (index < segments.length && segments[index].sequence < final.sequence) {
      merged.push(segments[index]);
      index += 1;
    }
    const held = index < segments.length && segments[index].sequence === final.sequence;
    if (held || merged.at(-1)?.sequence === final.sequence || ids.has(final.id)) continue;
    merged.push(final);
    ids.add(final.id);
    highestAdded = final.sequence;
  }
  if (highestAdded === null) return state;
  for (; index < segments.length; index += 1) merged.push(segments[index]);
  return {
    segments: merged,
    interim: interim !== null && interim.sequence <= highestAdded ? null : interim,
  };
}
