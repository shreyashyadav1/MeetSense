"""Live transcription sessions: one per meeting, one transcription source per session.

The first WebSocket for a meeting creates its ``MeetingSession``; later sockets
only subscribe. A session runs at most one source at a time - the scripted mock,
or a Deepgram stream opened by the first audio frame of the socket that owns it
- numbers final segments with a per-meeting sequence, converts timestamps to
seconds since the meeting started, stores final segments and fans every message
out to all subscribers. Fan-out never waits for a socket: each subscriber has a
bounded queue of its own (see ``Subscriber``).

When Redis is available a session also relays its messages through
``meeting:{id}:segments``, so viewers connected to other backend instances see
them. Source ownership is tracked per process: live audio for a meeting has to
reach a single instance (true for the single Railway service).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import uuid
from collections import deque
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum

from opentelemetry.trace import Span, Status, StatusCode
from redis.asyncio import Redis
from redis.asyncio.client import PubSub

from app.core.config import TranscriptionMode, settings
from app.core.tracing import deepgram_cost_usd, get_tracer
from app.models.schemas import Meeting, TranscriptSegment, UsageEvent
from app.models.ws import ErrorCode, ErrorMessage, ServerMessage, StatusMessage, TranscriptMessage
from app.services import deepgram_service, mock_transcription
from app.services.redis_service import segment_channel
from app.services.smart_meeting_store import SmartMeetingStore, smart_meeting_store
from app.services.transcription import (
    TranscriptionSource,
    TranscriptionUnavailableError,
    TranscriptResult,
)

logger = logging.getLogger(__name__)

# How long stop/disconnect waits for a source to deliver its last results.
FLUSH_TIMEOUT_SECONDS = 3.0
REDIS_TIMEOUT_SECONDS = 1.0


@dataclass(frozen=True, slots=True)
class CloseRequest:
    code: int


class MessageKind(StrEnum):
    """What a subscriber whose queue is full may do with a message."""

    # An interim result: dropped once a later transcript message supersedes it.
    INTERIM = "interim"
    # A final segment: never dropped.
    FINAL = "final"
    # Status, pong and error messages: never dropped.
    CONTROL = "control"


def message_kind(message: ServerMessage) -> MessageKind:
    if isinstance(message, TranscriptMessage):
        return MessageKind.FINAL if message.is_final else MessageKind.INTERIM
    return MessageKind.CONTROL


class Subscriber:
    """Outbound queue of one WebSocket connection; drained by its sender task.

    Queueing never blocks, and the queue holds at most ``max_queued`` messages.
    When a message arrives at a full queue, the queued interim results that a
    later transcript message supersedes are dropped. If that frees no room, the
    subscriber is evicted as a slow consumer: its backlog is discarded, a
    ``slow_consumer`` error and a close request take its place, and nothing
    else is accepted. A socket therefore receives every final segment, in
    sequence order, until it is told that it fell behind.
    """

    def __init__(self, label: str, *, max_queued: int | None = None) -> None:
        self.label = label
        self.max_queued = settings.ws_max_queued_messages if max_queued is None else max_queued
        self.dropped_interim = 0
        self._queue: deque[tuple[str, MessageKind]] = deque()
        # Sent once the queue is empty; nothing is accepted after it.
        self._close: CloseRequest | None = None
        self._ready = asyncio.Event()
        self._evicted = asyncio.Event()

    @property
    def queued(self) -> int:
        """Messages waiting to be sent, not counting a close request."""
        return len(self._queue)

    @property
    def closing(self) -> bool:
        """A close is queued, so nothing sent from now on reaches the socket."""
        return self._close is not None

    @property
    def evicted(self) -> bool:
        return self._evicted.is_set()

    async def wait_evicted(self) -> None:
        await self._evicted.wait()

    def send(self, message: ServerMessage) -> None:
        self.send_raw(message.model_dump_json(), message_kind(message))

    def send_raw(self, payload: str, kind: MessageKind = MessageKind.CONTROL) -> None:
        if self._close is not None:
            return
        if len(self._queue) >= self.max_queued:
            self._drop_superseded_interim(kind)
            if len(self._queue) >= self.max_queued:
                self._evict()
                return
        self._queue.append((payload, kind))
        self._ready.set()

    def close(self, code: int) -> None:
        if self._close is None:
            self._close = CloseRequest(code)
            self._ready.set()

    async def next(self) -> str | CloseRequest:
        while not self._queue:
            if self._close is not None:
                return self._close
            self._ready.clear()
            await self._ready.wait()
        return self._queue.popleft()[0]

    def _drop_superseded_interim(self, incoming: MessageKind) -> None:
        # Newest to oldest: once a transcript message (interim or final) has
        # been seen, every older interim result is superseded by it.
        superseded = incoming is not MessageKind.CONTROL
        kept: deque[tuple[str, MessageKind]] = deque()
        for payload, kind in reversed(self._queue):
            if kind is MessageKind.INTERIM and superseded:
                self.dropped_interim += 1
                continue
            superseded = superseded or kind is not MessageKind.CONTROL
            kept.appendleft((payload, kind))
        self._queue = kept

    def _evict(self) -> None:
        error = ErrorMessage.for_code(ErrorCode.SLOW_CONSUMER)
        self._queue.clear()
        self._queue.append((error.model_dump_json(), MessageKind.CONTROL))
        self._close = CloseRequest(error.close_code)
        self._evicted.set()
        self._ready.set()


class MeetingSession:
    def __init__(self, hub: TranscriptionHub, meeting: Meeting) -> None:
        self.meeting = meeting
        self.channel = segment_channel(meeting.id)
        self._hub = hub
        self._subscribers: list[Subscriber] = []
        self._owner: Subscriber | None = None
        self._source: TranscriptionSource | None = None
        self._source_mode: TranscriptionMode | None = None
        self._pump: asyncio.Task[None] | None = None
        self._last_sequence = 0
        # Highest final actually stored; a failed write leaves it below _last_sequence.
        self._stored_through = 0
        self._sequence_loaded = False
        # Set while no final is between being sent and being stored (see wait_stored).
        self._stored = asyncio.Event()
        self._stored.set()
        self._redis: Redis | None = None
        self._pubsub: PubSub | None = None
        self._relay: asyncio.Task[None] | None = None

    # --- Subscribers -----------------------------------------------------------

    def add(self, subscriber: Subscriber) -> None:
        self._subscribers.append(subscriber)

    def remove(self, subscriber: Subscriber) -> None:
        with contextlib.suppress(ValueError):
            self._subscribers.remove(subscriber)

    @property
    def is_idle(self) -> bool:
        return not self._subscribers and self._owner is None

    @property
    def last_number_unstored(self) -> bool:
        """The last final was sent, numbered, but its write failed, so the store lacks it."""
        return self._last_sequence > self._stored_through

    @property
    def last_sequence(self) -> int:
        return self._last_sequence

    async def wait_stored(self) -> None:
        """Return once every final sent so far is stored, or its write has failed.

        A socket that joins while a final is between the two misses it live, and could
        miss it in a fetch of the stored transcript too; waiting closes that window.
        """
        await self._stored.wait()

    # --- Transcription source --------------------------------------------------

    @property
    def has_source(self) -> bool:
        return self._owner is not None

    def owns_source(self, subscriber: Subscriber) -> bool:
        return self._owner is subscriber

    async def start_source(self, owner: Subscriber, mode: TranscriptionMode) -> None:
        """Start the meeting's transcription source, owned by ``owner``.

        Does nothing if a source is already running. Raises
        ``TranscriptionUnavailableError`` if Deepgram cannot be reached.
        """
        if self._owner is not None:
            return
        self._owner = owner  # claim first, so concurrent callers back off
        try:
            if not self._sequence_loaded:
                stored = await self._hub.store.get_last_sequence(self.meeting.id)
                # A number already sent with a final that failed to store is never reused.
                self._last_sequence = max(stored, self._hub.take_unstored_number(self.meeting.id))
                self._stored_through = stored
                self._sequence_loaded = True
            source = await self._open_source(mode)
        except BaseException:
            self._owner = None
            raise
        if source is None:
            self._owner = None
            owner.send(StatusMessage(status="stream_complete"))
            return
        offset = max(0.0, (datetime.now(UTC) - self.meeting.started_at).total_seconds())
        self._source, self._source_mode = source, mode
        self._pump = asyncio.create_task(
            self._run_source(source, mode, offset), name=f"transcription-{self.meeting.id}"
        )

    async def _open_source(self, mode: TranscriptionMode) -> TranscriptionSource | None:
        if mode == "mock":
            # Final segments so far = script lines already delivered.
            mock = mock_transcription.MockTranscriptionSource(start_index=self._last_sequence)
            return None if mock.exhausted else mock
        streamer = deepgram_service.DeepgramStreamer(settings.deepgram_api_key)
        await streamer.connect()
        return streamer

    async def send_audio(self, subscriber: Subscriber, chunk: bytes) -> None:
        if self._owner is subscriber and self._source is not None:
            await self._source.send_audio(chunk)

    async def stop_source(self, owner: Subscriber) -> None:
        """Flush and stop ``owner``'s source.

        Returns once the source's last results are published and stored, or
        after ``FLUSH_TIMEOUT_SECONDS``, whichever comes first.
        """
        pump, source = self._pump, self._source
        if self._owner is not owner or pump is None or source is None:
            return
        with contextlib.suppress(Exception):
            await source.finish()
        try:
            await asyncio.wait_for(asyncio.shield(pump), FLUSH_TIMEOUT_SECONDS)
        except TimeoutError:
            logger.warning(
                "Transcription for meeting %s did not flush within %.0fs; stopping it",
                self.meeting.id,
                FLUSH_TIMEOUT_SECONDS,
            )
            pump.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await pump
            await self.publish(StatusMessage(status="stream_complete"))

    def hand_over_source(self, owner: Subscriber) -> bool:
        """Let another viewer inherit a running mock script when its owner leaves.

        Deepgram streams can't be handed over: their audio comes from the owner.
        """
        if self._owner is not owner or self._source_mode != "mock":
            return False
        successor = next((s for s in self._subscribers if s is not owner and not s.closing), None)
        if successor is None:
            return False
        self._owner = successor
        return True

    async def _run_source(
        self, source: TranscriptionSource, mode: TranscriptionMode, offset: float
    ) -> None:
        attributes = {
            "meetsense.meeting_id": self.meeting.id,
            "meetsense.transcription.mode": mode,
        }
        # A span per stream; a Deepgram stream also adds a usage event when it ends.
        with get_tracer().start_as_current_span("transcribe", attributes=attributes) as span:
            first_sequence = self._last_sequence
            try:
                failure = await self._consume(source, offset)
                if failure is None:
                    await self.publish(StatusMessage(status="stream_complete"))
                else:
                    span.set_status(Status(StatusCode.ERROR, failure.value))
                    if (owner := self._owner) is not None:
                        error = ErrorMessage.for_code(failure)
                        owner.send(error)
                        owner.close(error.close_code)
            finally:
                with contextlib.suppress(Exception):
                    await source.aclose()
                if self._source is source:
                    self._owner = self._source = self._source_mode = self._pump = None
                span.set_attribute(
                    "meetsense.transcription.final_segments", self._last_sequence - first_sequence
                )
                if mode == "deepgram":
                    await self._record_stream_usage(source, span)

    async def _record_stream_usage(self, source: TranscriptionSource, span: Span) -> None:
        seconds = round(float(getattr(source, "audio_seconds", 0.0)), 3)
        cost = deepgram_cost_usd(seconds)
        span.set_attribute("meetsense.transcription.audio_seconds", seconds)
        span.set_attribute(
            "meetsense.transcription.audio_seconds_reported",
            bool(getattr(source, "audio_seconds_reported", False)),
        )
        if cost is not None:
            span.set_attribute("meetsense.transcription.cost_usd", cost)
        if seconds <= 0:
            return
        event = UsageEvent(
            id=str(uuid.uuid4()),
            meeting_id=self.meeting.id,
            kind="transcription",
            provider="deepgram",
            model=deepgram_service.MODEL,
            audio_seconds=seconds,
            cost_usd=cost,
            created_at=datetime.now(UTC),
        )
        try:
            await self._hub.store.add_usage(event)
        except Exception:
            logger.exception("Could not record transcription usage for meeting %s", self.meeting.id)

    async def _consume(self, source: TranscriptionSource, offset: float) -> ErrorCode | None:
        try:
            async for result in source.results():
                await self._publish_result(result, offset)
        except TranscriptionUnavailableError as error:
            logger.warning("Transcription for meeting %s stopped: %s", self.meeting.id, error)
            return ErrorCode.TRANSCRIPTION_UNAVAILABLE
        except Exception:
            logger.exception("Transcription for meeting %s failed", self.meeting.id)
            return ErrorCode.INTERNAL_ERROR
        return None

    async def _publish_result(self, result: TranscriptResult, offset: float) -> None:
        if result.is_final:
            self._last_sequence += 1
        segment = TranscriptSegment(
            id=str(uuid.uuid4()) if result.is_final else f"interim-{self.meeting.id}",
            meeting_id=self.meeting.id,
            # An interim result previews the segment that will take the next number.
            sequence=self._last_sequence if result.is_final else self._last_sequence + 1,
            speaker=result.speaker,
            text=result.text,
            timestamp=round(offset + result.start, 2),
            confidence=result.confidence,
            is_final=result.is_final,
        )
        if segment.is_final:
            self._stored.clear()
        try:
            await self.publish(TranscriptMessage.from_segment(segment))
            if segment.is_final:
                try:
                    await self._hub.store.add_segment(segment)
                except Exception:
                    logger.exception(
                        "Could not store segment %d of meeting %s",
                        segment.sequence,
                        self.meeting.id,
                    )
                else:
                    self._stored_through = max(self._stored_through, segment.sequence)
        finally:
            self._stored.set()

    # --- Fan-out -----------------------------------------------------------------

    async def publish(self, message: ServerMessage) -> None:
        payload, kind = message.model_dump_json(), message_kind(message)
        self._deliver(payload, kind)
        if self._redis is None:
            return
        envelope = json.dumps({"origin": self._hub.instance_id, "payload": payload, "kind": kind})
        try:
            await asyncio.wait_for(
                self._redis.publish(self.channel, envelope), REDIS_TIMEOUT_SECONDS
            )
        except Exception as error:
            logger.warning(
                "Redis publish for meeting %s failed (%s); relaying to other instances stopped",
                self.meeting.id,
                error,
            )
            await self._stop_relay()

    def _deliver(self, payload: str, kind: MessageKind) -> None:
        # Never awaits: a subscriber that can't keep up drops or evicts itself.
        for subscriber in tuple(self._subscribers):
            subscriber.send_raw(payload, kind)

    async def start_relay(self, redis: Redis) -> None:
        pubsub = redis.pubsub(ignore_subscribe_messages=True)
        try:
            async with asyncio.timeout(REDIS_TIMEOUT_SECONDS):
                await pubsub.subscribe(self.channel)
                # Wait for the confirmation, so the relay is live once join() returns.
                await pubsub.get_message(ignore_subscribe_messages=False, timeout=None)
        except Exception as error:
            logger.warning("Could not subscribe to %s (%s); relay disabled", self.channel, error)
            with contextlib.suppress(Exception):
                await pubsub.aclose()
            return
        self._redis, self._pubsub = redis, pubsub
        self._relay = asyncio.create_task(self._relay_loop(pubsub), name=f"relay-{self.meeting.id}")

    async def _relay_loop(self, pubsub: PubSub) -> None:
        """Deliver messages that other instances published for this meeting."""
        try:
            async for message in pubsub.listen():
                if message.get("type") != "message":
                    continue
                try:
                    envelope = json.loads(message["data"])
                    origin, payload = envelope["origin"], envelope["payload"]
                    # Without a kind, a message is never dropped.
                    kind = MessageKind(envelope.get("kind", MessageKind.CONTROL))
                except (ValueError, KeyError, TypeError):
                    logger.warning("Ignoring malformed message on %s", self.channel)
                    continue
                if origin != self._hub.instance_id and isinstance(payload, str):
                    self._deliver(payload, kind)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            logger.warning("Redis relay for meeting %s stopped (%s)", self.meeting.id, error)

    async def _stop_relay(self) -> None:
        relay, pubsub = self._relay, self._pubsub
        self._redis = self._pubsub = self._relay = None
        if relay is not None and relay is not asyncio.current_task():
            relay.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await relay
        if pubsub is not None:
            with contextlib.suppress(Exception):
                await pubsub.aclose()

    async def close(self) -> None:
        """Abort the running source (if any) and stop relaying."""
        if (pump := self._pump) is not None:
            pump.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await pump
        await self._stop_relay()


class TranscriptionHub:
    """Registry of the live sessions in this process."""

    def __init__(self, store: SmartMeetingStore, *, instance_id: str | None = None) -> None:
        self.store = store
        self.instance_id = instance_id or uuid.uuid4().hex
        self._sessions: dict[str, MeetingSession] = {}
        # The last number sent for each meeting whose session ended before that final was
        # stored. The next session numbers on from it rather than from the store, so clients
        # that hold the number don't drop a different line as a duplicate of it.
        self._unstored_numbers: dict[str, int] = {}

    def take_unstored_number(self, meeting_id: str) -> int:
        """The last number sent unstored for the meeting (0 if none), forgetting it."""
        return self._unstored_numbers.pop(meeting_id, 0)

    def session(self, meeting_id: str) -> MeetingSession | None:
        return self._sessions.get(meeting_id)

    async def join(
        self, meeting: Meeting, subscriber: Subscriber, *, redis: Redis | None = None
    ) -> MeetingSession:
        session = self._sessions.get(meeting.id)
        if session is not None:
            session.add(subscriber)
            return session
        session = MeetingSession(self, meeting)
        session.add(subscriber)
        self._sessions[meeting.id] = session
        if redis is not None:
            await session.start_relay(redis)
        return session

    async def leave(self, session: MeetingSession, subscriber: Subscriber) -> None:
        if session.owns_source(subscriber):
            await session.stop_source(subscriber)
        session.remove(subscriber)
        if session.is_idle and self._sessions.get(session.meeting.id) is session:
            del self._sessions[session.meeting.id]
            await session.close()
            if session.last_number_unstored:
                self._unstored_numbers[session.meeting.id] = session.last_sequence

    async def shutdown(self) -> None:
        sessions = list(self._sessions.values())
        self._sessions.clear()
        for session in sessions:
            await session.close()


transcription_hub = TranscriptionHub(smart_meeting_store)
