"""Bounded subscriber queues: what a slow socket may lose, and what it never does."""

from __future__ import annotations

import asyncio
import json
import random
from collections.abc import AsyncIterator
from typing import Any

import pytest

from app.models.ws import (
    ErrorCode,
    ErrorMessage,
    PongMessage,
    ServerMessage,
    StatusMessage,
    TranscriptMessage,
)
from app.services.smart_meeting_store import SmartMeetingStore
from app.services.transcription_hub import CloseRequest, Subscriber, TranscriptionHub
from tests.fakes import ScriptedSource

SLOW_CONSUMER = {
    "type": "error",
    "code": "slow_consumer",
    "message": "Your connection fell behind the live transcript.",
    "retryable": True,
}
SLOW_CONSUMER_CLOSE = CloseRequest(1013)


def transcript(sequence: int, *, final: bool, text: str | None = None) -> TranscriptMessage:
    return TranscriptMessage(
        id=f"segment-{sequence}" if final else "interim-m1",
        meeting_id="m1",
        sequence=sequence,
        speaker="Alice" if final else "",
        text=text or f"line {sequence}",
        timestamp=float(sequence),
        confidence=0.9,
        is_final=final,
    )


def wire(message: ServerMessage) -> dict[str, Any]:
    return json.loads(message.model_dump_json())


async def drain(subscriber: Subscriber) -> list[dict[str, Any] | CloseRequest]:
    """What the sender task would write now: queued messages, then any close request."""
    items: list[dict[str, Any] | CloseRequest] = []
    while subscriber.queued or subscriber.closing:
        item = await subscriber.next()
        if isinstance(item, CloseRequest):
            items.append(item)
            break
        items.append(json.loads(item))
    return items


def test_slow_consumer_is_a_retryable_error_closed_with_1013() -> None:
    error = ErrorMessage.for_code(ErrorCode.SLOW_CONSUMER)
    assert wire(error) == SLOW_CONSUMER
    assert error.close_code == 1013


# --- One subscriber ------------------------------------------------------------------


async def test_a_queue_that_is_not_full_delivers_everything_in_order() -> None:
    subscriber = Subscriber("viewer", max_queued=4)
    messages = [
        transcript(1, final=False),
        transcript(1, final=True),
        transcript(2, final=False),
        PongMessage(),
    ]
    for message in messages:
        subscriber.send(message)
    assert await drain(subscriber) == [wire(m) for m in messages]
    assert (subscriber.evicted, subscriber.dropped_interim) == (False, 0)


async def test_a_full_queue_drops_superseded_interim_results_first() -> None:
    subscriber = Subscriber("viewer", max_queued=4)
    hel = transcript(1, final=False, text="Hel")
    hello_wor = transcript(1, final=False, text="Hello wor")
    hello_world = transcript(1, final=True, text="Hello world.")
    how = transcript(2, final=False, text="How")
    for message in (hel, hello_wor, hello_world, how):
        subscriber.send(message)

    # The queue is full. A pong supersedes nothing, so only the two interim
    # results that the final replaced make room; "How" is still news.
    subscriber.send(PongMessage())

    assert not subscriber.evicted
    assert subscriber.dropped_interim == 2
    assert await drain(subscriber) == [wire(hello_world), wire(how), wire(PongMessage())]


async def test_a_newer_transcript_message_supersedes_the_newest_queued_interim() -> None:
    subscriber = Subscriber("viewer", max_queued=2)
    first, preview, second = (
        transcript(1, final=True),
        transcript(2, final=False),
        transcript(2, final=True),
    )
    for message in (first, preview, second):
        subscriber.send(message)

    assert subscriber.dropped_interim == 1
    assert await drain(subscriber) == [wire(first), wire(second)]


@pytest.mark.parametrize(
    "backlog",
    [
        # Finals and control messages are never dropped.
        (transcript(1, final=True), StatusMessage(status="stream_complete"), PongMessage()),
        # Nothing supersedes the newest interim result yet, so it is kept too.
        (transcript(1, final=True), transcript(2, final=True), transcript(3, final=False)),
    ],
)
async def test_a_queue_with_nothing_to_drop_evicts_with_the_error_before_the_close(
    backlog: tuple[ServerMessage, ...],
) -> None:
    subscriber = Subscriber("viewer", max_queued=3)
    for message in backlog:
        subscriber.send(message)
    assert not subscriber.evicted

    subscriber.send(PongMessage())

    assert subscriber.evicted
    # The backlog is discarded: the error is the next frame and the close follows it.
    assert subscriber.queued == 1
    assert await drain(subscriber) == [SLOW_CONSUMER, SLOW_CONSUMER_CLOSE]


async def test_an_evicted_subscriber_accepts_nothing_more() -> None:
    subscriber = Subscriber("viewer", max_queued=2)
    for sequence in range(1, 4):
        subscriber.send(transcript(sequence, final=True))
    assert subscriber.evicted

    subscriber.send(transcript(4, final=True))
    subscriber.send(ErrorMessage.for_code(ErrorCode.INTERNAL_ERROR))
    subscriber.close(1011)

    assert await drain(subscriber) == [SLOW_CONSUMER, SLOW_CONSUMER_CLOSE]


async def test_a_closing_subscriber_is_never_evicted() -> None:
    subscriber = Subscriber("viewer", max_queued=16)
    subscriber.send(StatusMessage(status="stopped"))
    subscriber.close(1000)
    for sequence in range(1, 50):
        subscriber.send(transcript(sequence, final=True))

    assert not subscriber.evicted
    assert await drain(subscriber) == [wire(StatusMessage(status="stopped")), CloseRequest(1000)]


async def test_finals_arrive_in_order_without_gaps_until_the_slow_consumer_error() -> None:
    """Random publish/read interleavings, from readers that keep up and readers that don't."""
    outcomes = set()
    for seed in range(60):
        rng = random.Random(seed)
        subscriber = Subscriber("viewer", max_queued=16)
        read_probability = rng.choice((0.1, 0.4, 0.9))
        published_finals = 0
        received: list[dict[str, Any]] = []
        close: CloseRequest | None = None

        for _ in range(300):
            roll = rng.random()
            if roll < 0.6:
                subscriber.send(transcript(published_finals + 1, final=False))
            elif roll < 0.9:
                published_finals += 1
                subscriber.send(transcript(published_finals, final=True))
            else:
                subscriber.send(PongMessage())
            while close is None and subscriber.queued and rng.random() < read_probability:
                item = await subscriber.next()
                if isinstance(item, CloseRequest):
                    close = item
                else:
                    received.append(json.loads(item))
        for item in await drain(subscriber):
            if isinstance(item, CloseRequest):
                close = item
            else:
                received.append(item)

        finals = [m["sequence"] for m in received if m["type"] == "transcript" and m["is_final"]]
        if subscriber.evicted:
            assert (received[-1], close) == (SLOW_CONSUMER, SLOW_CONSUMER_CLOSE)
            assert finals == list(range(1, len(finals) + 1))  # a gap-free prefix
        else:
            assert close is None
            assert finals == list(range(1, published_finals + 1))  # every final
        # No interim result arrives after the final it previews.
        last_final = 0
        for message in received:
            if message["type"] != "transcript":
                continue
            if message["is_final"]:
                last_final = message["sequence"]
            else:
                assert message["sequence"] == last_final + 1
        outcomes.add(subscriber.evicted)
    assert outcomes == {True, False}


# --- A meeting's session ---------------------------------------------------------------


async def test_a_slow_subscriber_never_blocks_publishing_or_delays_other_subscribers() -> None:
    store = SmartMeetingStore()
    meeting = await store.create_meeting("Fan-out")
    hub = TranscriptionHub(store, instance_id="instance-a")
    fast, stalled = Subscriber("fast", max_queued=16), Subscriber("stalled", max_queued=16)
    session = await hub.join(meeting, fast)
    await hub.join(meeting, stalled)
    received: list[dict[str, Any]] = []

    async def read_fast() -> None:
        while not isinstance(item := await fast.next(), CloseRequest):
            received.append(json.loads(item))

    reader = asyncio.create_task(read_fast())
    try:
        # The stalled subscriber is never read. Publishing still never waits.
        async with asyncio.timeout(2):
            for sequence in range(1, 201):
                await session.publish(transcript(sequence, final=False))
                await session.publish(transcript(sequence, final=True))
                await asyncio.sleep(0)  # a real source yields between results
        await asyncio.sleep(0)

        finals = [m["sequence"] for m in received if m["is_final"]]
        assert finals == list(range(1, 201))
        assert len(received) == 400
        assert not fast.evicted
        assert stalled.evicted
        assert await drain(stalled) == [SLOW_CONSUMER, SLOW_CONSUMER_CLOSE]
    finally:
        reader.cancel()
        await hub.shutdown()


async def test_a_mock_script_is_never_handed_to_an_evicted_viewer(
    scripted_source: type[ScriptedSource],
) -> None:
    scripted_source.reset(auto_release=False)
    store = SmartMeetingStore()
    meeting = await store.create_meeting("Hand-over")
    hub = TranscriptionHub(store, instance_id="instance-a")
    owner, healthy = Subscriber("owner"), Subscriber("healthy")
    evicted = Subscriber("evicted", max_queued=16)
    session = await hub.join(meeting, owner)
    await hub.join(meeting, evicted)  # first in line for the script
    await hub.join(meeting, healthy)
    try:
        await session.start_source(owner, "mock")
        for _ in range(17):
            evicted.send(PongMessage())
        assert evicted.evicted

        assert session.hand_over_source(owner)
        assert session.owns_source(healthy)
    finally:
        await hub.shutdown()


# --- Across instances ---------------------------------------------------------------


class FakeBroker:
    """In-memory pub/sub standing in for Redis, shared by several hubs."""

    def __init__(self) -> None:
        self.channels: dict[str, list[asyncio.Queue[dict[str, Any]]]] = {}

    def client(self) -> Any:
        return _FakeRedis(self)

    async def delivered(self) -> None:
        """Wait until every relay has handled everything published so far."""
        for queues in self.channels.values():
            for queue in queues:
                await queue.join()


class _FakeRedis:
    def __init__(self, broker: FakeBroker) -> None:
        self._broker = broker

    def pubsub(self, **_: Any) -> _FakePubSub:
        return _FakePubSub(self._broker)

    async def publish(self, channel: str, data: str) -> int:
        queues = self._broker.channels.get(channel, [])
        for queue in queues:
            queue.put_nowait({"type": "message", "channel": channel, "data": data})
        return len(queues)


class _FakePubSub:
    def __init__(self, broker: FakeBroker) -> None:
        self._broker = broker
        self._queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def subscribe(self, channel: str) -> None:
        self._broker.channels.setdefault(channel, []).append(self._queue)
        self._queue.put_nowait({"type": "subscribe", "channel": channel, "data": 1})

    async def get_message(self, **_: Any) -> dict[str, Any]:
        message = await self._queue.get()
        self._queue.task_done()
        return message

    async def listen(self) -> AsyncIterator[dict[str, Any]]:
        while True:
            message = await self._queue.get()
            try:
                yield message
            finally:
                # Reached when the relay asks for the next message.
                self._queue.task_done()

    async def aclose(self) -> None:
        return None


async def test_relayed_messages_keep_their_kind() -> None:
    store = SmartMeetingStore()
    meeting = await store.create_meeting("Relay")
    broker = FakeBroker()
    hub_a = TranscriptionHub(store, instance_id="instance-a")
    hub_b = TranscriptionHub(store, instance_id="instance-b")
    viewer_a, viewer_b = Subscriber("a"), Subscriber("b", max_queued=16)
    try:
        session_a = await hub_a.join(meeting, viewer_a, redis=broker.client())
        session_b = await hub_b.join(meeting, viewer_b, redis=broker.client())

        for words in range(1, 16):
            await session_a.publish(transcript(1, final=False, text=f"{words} words"))
        first, preview = transcript(1, final=True), transcript(2, final=False)
        await session_a.publish(first)
        await broker.delivered()
        assert viewer_b.queued == 16

        # Viewer B's queue is full, mostly of interim results relayed from
        # instance A; the next transcript message makes room by dropping them.
        await session_a.publish(preview)
        await broker.delivered()
        assert (viewer_b.evicted, viewer_b.dropped_interim) == (False, 15)
        assert await drain(viewer_b) == [wire(first), wire(preview)]

        # An envelope without a kind (from an older instance) is never dropped:
        # sixteen of them fill the queue and the seventeenth evicts the viewer.
        legacy = json.dumps(
            {"origin": "instance-old", "payload": transcript(3, final=False).model_dump_json()}
        )
        for _ in range(17):
            await broker.client().publish(session_b.channel, legacy)
        await broker.delivered()
        assert (viewer_b.evicted, viewer_b.dropped_interim) == (True, 15)
    finally:
        await hub_a.shutdown()
        await hub_b.shutdown()
