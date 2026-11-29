import { describe, expect, it } from 'vitest';
import type { LiveSegment, TranscriptSegment } from '../types';
import {
  applySegment,
  EMPTY_TRANSCRIPT,
  mergeFinals,
  parseStoredFinals,
  storedFinal,
  type TranscriptState,
} from './transcript';

function segment(sequence: number, overrides: Partial<LiveSegment> = {}): LiveSegment {
  return {
    id: `seg-${String(sequence)}`,
    meeting_id: 'm1',
    speaker: 'Speaker 1',
    text: `text ${String(sequence)}`,
    timestamp: sequence,
    confidence: 0.9,
    is_final: true,
    sequence,
    ...overrides,
  };
}

const interim = (sequence: number, text = `partial ${String(sequence)}`) =>
  segment(sequence, { id: 'interim-m1', is_final: false, text });

const apply = (...segments: LiveSegment[]): TranscriptState =>
  segments.reduce(applySegment, EMPTY_TRANSCRIPT);

describe('applySegment', () => {
  it('keeps final segments in sequence order when they arrive out of order', () => {
    const state = apply(segment(2), segment(5), segment(1), segment(4), segment(3));
    expect(state.segments.map((s) => s.sequence)).toEqual([1, 2, 3, 4, 5]);
  });

  it('drops duplicate finals by sequence or id and returns the same state', () => {
    const state = apply(segment(1), segment(2));
    expect(applySegment(state, segment(2))).toBe(state);
    expect(applySegment(state, segment(9, { id: 'seg-1' }))).toBe(state);
  });

  it('replaces the interim with newer interim results', () => {
    const state = apply(interim(3, 'Hel'), interim(4, 'Hello'));
    expect(state.interim?.text).toBe('Hello');
    expect(state.segments).toEqual([]);
  });

  it('accepts updated interim text that reuses the current sequence', () => {
    const state = apply(interim(3, 'Hel'), interim(3, 'Hello'));
    expect(state.interim?.text).toBe('Hello');
  });

  it('ignores interim results older than the current interim or the last final', () => {
    const withInterim = apply(interim(6));
    expect(applySegment(withInterim, interim(5))).toBe(withInterim);

    const withFinal = apply(segment(8));
    expect(applySegment(withFinal, interim(8))).toBe(withFinal);
    expect(applySegment(withFinal, interim(7))).toBe(withFinal);
  });

  it('clears the interim once a final at or after its sequence arrives', () => {
    expect(apply(interim(4), segment(4)).interim).toBeNull();
    expect(apply(interim(4), segment(5)).interim).toBeNull();
  });

  it('keeps a newer interim when a late final fills an earlier gap', () => {
    const state = apply(segment(1), segment(3), interim(4), segment(2));
    expect(state.interim?.sequence).toBe(4);
    expect(state.segments.map((s) => s.sequence)).toEqual([1, 2, 3]);
  });
});

describe('storedFinal', () => {
  const stored: TranscriptSegment = {
    id: 'seg-3',
    meeting_id: 'm1',
    speaker: 'Alice',
    text: 'Stored line.',
    timestamp: 12.5,
    confidence: 0.9,
    is_final: true,
    sequence: 3,
  };

  it('turns a stored segment into a live final marked as restored', () => {
    expect(storedFinal(stored)).toEqual({ ...stored, is_final: true, sequence: 3, restored: true });
    expect(storedFinal({ ...stored, is_final: undefined })?.is_final).toBe(true);
  });

  it('rejects segments that cannot be ordered or are not final', () => {
    expect(storedFinal({ ...stored, sequence: undefined })).toBeNull();
    expect(storedFinal({ ...stored, sequence: 2.5 })).toBeNull();
    expect(storedFinal({ ...stored, is_final: false })).toBeNull();
    expect(storedFinal({ ...stored, id: 7 } as unknown as TranscriptSegment)).toBeNull();
    expect(storedFinal(null)).toBeNull();
    expect(storedFinal('seg-3')).toBeNull();
  });

  it('merges with live finals by sequence, without duplicates', () => {
    const live = apply(segment(1), segment(3));
    const merged = [stored, { ...stored, id: 'seg-2', sequence: 2 }]
      .map((s) => storedFinal(s))
      .filter((s) => s !== null)
      .reduce(applySegment, live);
    expect(merged.segments.map((s) => s.sequence)).toEqual([1, 2, 3]);
  });
});

describe('parseStoredFinals', () => {
  const stored = (sequence: number) => ({ ...segment(sequence), is_final: true });

  it('returns the finals in sequence order', () => {
    expect(parseStoredFinals([stored(3), stored(1), stored(2)])?.map((s) => s.sequence)).toEqual([1, 2, 3]);
    expect(parseStoredFinals([])).toEqual([]);
  });

  it('rejects anything that is not a list of finals, so the fetch counts as failed', () => {
    expect(parseStoredFinals('<!doctype html><html></html>')).toBeNull();
    expect(parseStoredFinals({ detail: 'Not found' })).toBeNull();
    expect(parseStoredFinals(null)).toBeNull();
    expect(parseStoredFinals([stored(1), null])).toBeNull();
    expect(parseStoredFinals([stored(1), { id: 'x' }])).toBeNull();
  });
});

describe('mergeFinals', () => {
  const restored = (sequence: number, overrides: Partial<LiveSegment> = {}) =>
    segment(sequence, { restored: true, ...overrides });

  it('merges a batch in sequence order, keeping finals it already has', () => {
    const live = apply(segment(1), segment(4), segment(6));
    const merged = mergeFinals(live, [restored(2), restored(3), restored(4), restored(5), restored(7)]);
    expect(merged.segments.map((s) => s.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(merged.segments[3]).toBe(live.segments[1]); // the live copy of 4 stays
  });

  it('drops duplicates by id and within the batch, and returns the same state if nothing is new', () => {
    const live = apply(segment(1), segment(2));
    expect(mergeFinals(live, [restored(1), restored(2)])).toBe(live);
    expect(mergeFinals(live, [restored(9, { id: 'seg-1' })])).toBe(live);
    expect(mergeFinals(live, [restored(3), restored(3)]).segments.map((s) => s.sequence)).toEqual([1, 2, 3]);
    expect(mergeFinals(live, [])).toBe(live);
  });

  it('clears the interim only when a merged final reaches its number', () => {
    const withInterim = apply(segment(1), interim(5));
    expect(mergeFinals(withInterim, [restored(2), restored(3)]).interim?.sequence).toBe(5);
    expect(mergeFinals(withInterim, [restored(5)]).interim).toBeNull();
  });

  it('agrees with folding the batch in one final at a time', () => {
    const live = apply(segment(2), segment(5), segment(9), interim(10));
    const batch = [1, 2, 3, 6, 9, 10].map((n) => restored(n));
    const folded = batch.reduce(applySegment, live);
    const merged = mergeFinals(live, batch);
    expect(merged.segments.map((s) => s.id)).toEqual(folded.segments.map((s) => s.id));
    expect(merged.interim).toBe(folded.interim);
  });
});
