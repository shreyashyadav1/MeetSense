"""What a live client relies on to fill the gaps a dropped connection leaves.

A client that receives a transcript message numbered N fetches the stored
finals after the last one it holds (``GET /transcript?after_sequence=``). That
only works if every final numbered below N is already stored, or never will
be, by the time message N goes out.
"""

from __future__ import annotations

import json

from app.models.schemas import TranscriptSegment
from app.services.meeting_store import MeetingStore
from app.services.smart_meeting_store import SmartMeetingStore
from app.services.transcription import TranscriptResult
from app.services.transcription_hub import MessageKind, Subscriber, TranscriptionHub
from tests.fakes import ScriptedSource, final, interim


class RecordingStore(MeetingStore):
    """In-memory store that keeps the order in which finals were stored."""

    def __init__(self) -> None:
        super().__init__()
        self.stored: list[int] = []

    async def add_segment(self, segment: TranscriptSegment) -> TranscriptSegment:
        self.stored.append(segment.sequence)
        return await super().add_segment(segment)


class StoreWatcher(Subscriber):
    """Notes what was already stored whenever a transcript message is queued for it."""

    def __init__(self, store: RecordingStore) -> None:
        super().__init__("watcher")
        self._store = store
        self.seen: list[tuple[int, bool, list[int]]] = []

    def send_raw(self, payload: str, kind: MessageKind = MessageKind.CONTROL) -> None:
        message = json.loads(payload)
        if message.get("type") == "transcript":
            self.seen.append((message["sequence"], message["is_final"], list(self._store.stored)))
        super().send_raw(payload, kind)


def script(lines: int) -> list[TranscriptResult]:
    """An interim result, then the final, for each of ``lines`` lines."""
    return [result for n in range(lines) for result in (interim(f"line {n}"), final(f"Line {n}."))]


async def queued_finals(subscriber: Subscriber) -> list[int]:
    """Sequences of the final segments waiting in ``subscriber``'s queue, read off it."""
    sequences = []
    while subscriber.queued:
        item = await subscriber.next()
        message = json.loads(item) if isinstance(item, str) else {}
        if message.get("type") == "transcript" and message["is_final"]:
            sequences.append(message["sequence"])
    return sequences


async def test_every_earlier_final_is_stored_before_a_transcript_message_goes_out(
    scripted_source: type[ScriptedSource],
) -> None:
    scripted_source.reset(*script(6), complete=True)
    memory = RecordingStore()
    store = SmartMeetingStore(fallback=memory)
    meeting = await store.create_meeting("Ordering")
    hub = TranscriptionHub(store, instance_id="instance-a")
    watcher = StoreWatcher(memory)
    session = await hub.join(meeting, watcher)
    try:
        await session.start_source(watcher, "mock")
        await session.stop_source(watcher)
    finally:
        await hub.shutdown()

    # An interim numbered N previews final N, so finals 1..N-1 exist; final N
    # comes after them. Either way, a fetch sent now must find all of them.
    assert [(sequence, is_final) for sequence, is_final, _ in watcher.seen] == [
        (n, is_final) for n in range(1, 7) for is_final in (False, True)
    ]
    for sequence, _, stored in watcher.seen:
        assert stored[: sequence - 1] == list(range(1, sequence)), f"{sequence} went out too early"


async def test_a_viewer_cut_off_as_a_slow_consumer_can_fetch_exactly_what_it_missed(
    scripted_source: type[ScriptedSource],
) -> None:
    store = SmartMeetingStore()
    meeting = await store.create_meeting("Catch-up")
    hub = TranscriptionHub(store, instance_id="instance-a")
    owner, viewer = Subscriber("owner"), Subscriber("viewer", max_queued=16)
    session = await hub.join(meeting, owner)
    await hub.join(meeting, viewer)
    try:
        # The viewer keeps up with the first five lines...
        scripted_source.reset(*script(5), complete=True)
        await session.start_source(owner, "mock")
        await session.stop_source(owner)
        received = await queued_finals(viewer)
        # ...then stops reading while 35 more are spoken, and is cut off.
        scripted_source.reset(*script(35), complete=True)
        await session.start_source(owner, "mock")
        await session.stop_source(owner)
    finally:
        await hub.shutdown()

    assert received == [1, 2, 3, 4, 5]
    assert viewer.evicted
    assert await queued_finals(viewer) == []  # its backlog was discarded
    missed = await store.get_segments(meeting.id, after_sequence=received[-1])
    assert [s.sequence for s in missed] == list(range(6, 41))
