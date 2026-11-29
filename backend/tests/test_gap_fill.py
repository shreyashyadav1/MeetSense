"""What a live client relies on to fill the gaps a dropped connection leaves.

A client that receives a transcript message numbered N fetches the stored
finals after the last one it holds (``GET /transcript?after_sequence=``). That
only works if every final numbered below N is already stored, or never will
be, by the time message N goes out.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest

from app.api import websocket as websocket_api
from app.core.config import settings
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


# --- `connected` and the join ----------------------------------------------------------


class GatedStore(MeetingStore):
    """In-memory store whose writes wait for ``gate``, like a slow PostgreSQL commit."""

    def __init__(self) -> None:
        super().__init__()
        self.gate = asyncio.Event()
        self.gate.set()

    async def add_segment(self, segment: TranscriptSegment) -> TranscriptSegment:
        await self.gate.wait()
        return await super().add_segment(segment)


class FakeSocket:
    """Enough of a Starlette WebSocket for StreamConnection; records what it is sent."""

    def __init__(self) -> None:
        self.headers: dict[str, str] = {}
        self.client = None
        self.sent: list[dict[str, Any]] = []
        self.connected = asyncio.Event()
        self._gone = asyncio.Event()

    async def send_text(self, text: str) -> None:
        message = json.loads(text)
        self.sent.append(message)
        if message.get("status") == "connected":
            self.connected.set()

    async def close(self, code: int = 1000) -> None:
        self._gone.set()

    async def receive(self) -> dict[str, Any]:
        await self._gone.wait()
        return {"type": "websocket.disconnect"}

    def hang_up(self) -> None:
        self._gone.set()


async def ticks(count: int = 20) -> None:
    """Let every ready task run a few steps."""
    for _ in range(count):
        await asyncio.sleep(0)


@pytest.fixture
def viewer_setup(
    scripted_source: type[ScriptedSource], monkeypatch: pytest.MonkeyPatch
) -> type[ScriptedSource]:
    """Deepgram mode, so a joining viewer starts no source of its own."""
    monkeypatch.setattr(settings, "mock_transcription", False)
    return scripted_source


async def test_connected_is_sent_only_once_the_socket_has_joined(
    viewer_setup: type[ScriptedSource], monkeypatch: pytest.MonkeyPatch
) -> None:
    store = SmartMeetingStore()
    meeting = await store.create_meeting("Join first")
    hub = TranscriptionHub(store, instance_id="instance-a")
    monkeypatch.setattr(websocket_api, "transcription_hub", hub)
    redis_answered = asyncio.Event()

    async def slow_redis_check() -> bool:  # REDIS_URL is set and its PING takes a moment
        await redis_answered.wait()
        return False

    monkeypatch.setattr(websocket_api, "_redis_available", slow_redis_check)
    owner = Subscriber("owner")
    session = await hub.join(meeting, owner)
    viewer_setup.reset(final("Last line."), auto_release=False, complete=True)
    await session.start_source(owner, "mock")

    socket = FakeSocket()
    connection = websocket_api.StreamConnection(
        socket,  # type: ignore[arg-type]
        meeting,
        "10.0.0.1",
    )
    run = asyncio.create_task(connection.run())
    try:
        await ticks()
        assert socket.sent == []  # not even `connected` before the join
        # The last line is spoken and stored, and the source ends, while the viewer waits.
        viewer_setup.instances[-1].released.set()
        await ticks()
        redis_answered.set()
        await asyncio.wait_for(socket.connected.wait(), 1)
        # The fetch the client sends on `connected` finds that line.
        fetched = await store.get_segments(meeting.id, after_sequence=0)
        assert [s.sequence for s in fetched] == [1]
    finally:
        socket.hang_up()
        await asyncio.wait_for(run, 2)
        await hub.shutdown()


async def test_connected_waits_for_a_final_that_is_still_being_stored(
    viewer_setup: type[ScriptedSource], monkeypatch: pytest.MonkeyPatch
) -> None:
    memory = GatedStore()
    store = SmartMeetingStore(fallback=memory)
    meeting = await store.create_meeting("Slow write")
    hub = TranscriptionHub(store, instance_id="instance-a")
    monkeypatch.setattr(websocket_api, "transcription_hub", hub)

    async def no_redis() -> bool:
        return False

    monkeypatch.setattr(websocket_api, "_redis_available", no_redis)
    owner = Subscriber("owner")
    session = await hub.join(meeting, owner)
    viewer_setup.reset(final("Last line."), auto_release=False, complete=True)
    await session.start_source(owner, "mock")
    memory.gate.clear()
    viewer_setup.instances[-1].released.set()
    await ticks()
    assert await queued_finals(owner) == [1]  # sent before the viewer joined; not stored yet

    socket = FakeSocket()
    connection = websocket_api.StreamConnection(
        socket,  # type: ignore[arg-type]
        meeting,
        "10.0.0.1",
    )
    run = asyncio.create_task(connection.run())
    try:
        await ticks()
        assert socket.sent == []  # joined, but a fetch now would miss final 1
        memory.gate.set()
        await asyncio.wait_for(socket.connected.wait(), 1)
        assert [s.sequence for s in await store.get_segments(meeting.id)] == [1]
        await ticks()
        assert [m.get("status") for m in socket.sent] == ["connected", "stream_complete"]
    finally:
        socket.hang_up()
        await asyncio.wait_for(run, 2)
        await hub.shutdown()
