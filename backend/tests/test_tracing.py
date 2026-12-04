"""Request and provider spans, and the per-meeting usage ledger."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta

import groq
import pytest
from fastapi.testclient import TestClient
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, StatusCode
from websockets.asyncio.server import ServerConnection

from app.core.config import Settings, settings
from app.core.tracing import TRACE_ID_HEADER, deepgram_cost_usd, groq_cost_usd
from app.models.schemas import Meeting, MeetingUsage, UsageEvent
from app.services.ai_service import AIUpstreamError, generate_insights
from app.services.deepgram_service import DeepgramStreamer
from app.services.smart_meeting_store import smart_meeting_store
from app.services.transcription import TranscriptionUnavailableError
from tests.fakes import GROQ_REQUEST, VALID_INSIGHTS, FakeDeepgram, FakeGroq
from tests.test_ai_service import segments
from tests.test_deepgram_service import fake_deepgram as deepgram_server
from tests.test_meetings_api import create_meeting, seed_transcript
from tests.test_websocket import is_status, receive_until, stream_url

TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"

# 1,000 input and 200 output tokens at the default gpt-oss-120b prices.
FAKE_COMPLETION_COST = (1_000 * 0.15 + 200 * 0.60) / 1e6


def _event(kind: str, cost: float | None, **fields: float) -> UsageEvent:
    return UsageEvent(
        id=f"e-{kind}-{cost}",
        meeting_id="m1",
        kind=kind,  # type: ignore[arg-type]
        provider="deepgram" if kind == "transcription" else "groq",
        model="nova-2" if kind == "transcription" else "openai/gpt-oss-120b",
        cost_usd=cost,
        created_at=datetime.now(UTC),
        **fields,  # type: ignore[arg-type]
    )


# --- Prices --------------------------------------------------------------------------


def test_default_prices_are_documented_list_prices() -> None:
    fields = Settings.model_fields
    assert fields["groq_input_usd_per_mtok"].default == 0.15
    assert fields["groq_output_usd_per_mtok"].default == 0.60
    # Nova-2 streaming $0.35/h + diarization $0.12/h.
    assert fields["deepgram_usd_per_audio_hour"].default == 0.47


def test_cost_estimates(monkeypatch: pytest.MonkeyPatch) -> None:
    assert groq_cost_usd(1_000, 200) == pytest.approx(FAKE_COMPLETION_COST)
    assert deepgram_cost_usd(3600) == pytest.approx(0.47)
    monkeypatch.setattr(settings, "groq_output_usd_per_mtok", None)
    monkeypatch.setattr(settings, "deepgram_usd_per_audio_hour", None)
    assert groq_cost_usd(1_000, 200) is None
    assert deepgram_cost_usd(3600) is None


def test_blank_price_means_unknown() -> None:
    assert Settings(groq_input_usd_per_mtok="", _env_file=None).groq_input_usd_per_mtok is None


# --- Requests ------------------------------------------------------------------------


def test_request_span_is_named_after_the_route_and_continues_the_caller(
    client: TestClient, spans: InMemorySpanExporter
) -> None:
    response = client.get("/api/meetings/abc-123", headers={"traceparent": TRACEPARENT})

    assert response.status_code == 404
    assert response.headers[TRACE_ID_HEADER] == "0af7651916cd43dd8448eb211c80319c"
    (span,) = [s for s in spans.get_finished_spans() if s.kind == SpanKind.SERVER]
    assert span.name == "GET /api/meetings/{meeting_id}"
    assert span.attributes["http.route"] == "/api/meetings/{meeting_id}"
    assert span.attributes["http.response.status_code"] == 404
    assert span.parent is not None and span.parent.span_id == 0xB7AD6B7169203331
    assert span.status.status_code == StatusCode.UNSET


def test_framework_spans_are_off_so_each_request_has_one_server_span(
    client: TestClient, spans: InMemorySpanExporter
) -> None:
    client.get("/health")

    scopes = {s.instrumentation_scope.name for s in spans.get_finished_spans()}
    assert "fastapi" not in scopes
    assert len([s for s in spans.get_finished_spans() if s.kind == SpanKind.SERVER]) == 1


def test_every_response_names_its_trace(client: TestClient) -> None:
    first = client.get("/health").headers[TRACE_ID_HEADER]
    second = client.get("/health").headers[TRACE_ID_HEADER]
    assert len(first) == 32 and first != second


def test_trace_id_header_is_exposed_to_browsers(client: TestClient) -> None:
    response = client.get("/health", headers={"Origin": "http://localhost:5173"})
    assert TRACE_ID_HEADER.lower() in response.headers["access-control-expose-headers"].lower()


# --- Groq ----------------------------------------------------------------------------


async def test_completion_span_and_usage(
    fake_groq: type[FakeGroq], spans: InMemorySpanExporter
) -> None:
    fake_groq.reset(VALID_INSIGHTS)
    usage: list[UsageEvent] = []
    await generate_insights("m1", "Roadmap", segments(3), usage=usage)

    (event,) = usage
    assert (event.kind, event.provider, event.model) == ("insights", "groq", settings.groq_model)
    assert (event.input_tokens, event.output_tokens) == (1_000, 200)
    assert event.cost_usd == pytest.approx(FAKE_COMPLETION_COST)
    (span,) = spans.get_finished_spans()
    assert span.name == f"chat {settings.groq_model}"
    assert span.kind == SpanKind.CLIENT
    assert span.attributes["gen_ai.provider.name"] == "groq"
    assert span.attributes["gen_ai.usage.input_tokens"] == 1_000
    assert span.attributes["gen_ai.usage.output_tokens"] == 200
    assert span.attributes["meetsense.llm.cost_usd"] == pytest.approx(FAKE_COMPLETION_COST)
    assert span.attributes["meetsense.meeting_id"] == "m1"


async def test_a_retried_reply_records_both_billed_calls(fake_groq: type[FakeGroq]) -> None:
    fake_groq.reset("not json", VALID_INSIGHTS)
    usage: list[UsageEvent] = []
    await generate_insights("m1", "Roadmap", segments(3), usage=usage)
    assert len(usage) == 2


async def test_failed_call_is_an_error_span_without_usage(
    fake_groq: type[FakeGroq], spans: InMemorySpanExporter
) -> None:
    fake_groq.reset(groq.APIConnectionError(request=GROQ_REQUEST))
    usage: list[UsageEvent] = []
    with pytest.raises(AIUpstreamError):
        await generate_insights("m1", "Roadmap", segments(3), usage=usage)
    assert usage == []
    (span,) = spans.get_finished_spans()
    assert span.status.status_code == StatusCode.ERROR


async def test_unpriced_model_records_tokens_without_cost(
    fake_groq: type[FakeGroq], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "groq_input_usd_per_mtok", None)
    fake_groq.reset(VALID_INSIGHTS)
    usage: list[UsageEvent] = []
    await generate_insights("m1", "Roadmap", segments(3), usage=usage)
    assert usage[0].cost_usd is None and usage[0].input_tokens == 1_000


# --- Usage endpoint ------------------------------------------------------------------


def test_summarize_adds_to_the_meeting_usage(client: TestClient, fake_groq: type[FakeGroq]) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    fake_groq.reset(VALID_INSIGHTS, VALID_INSIGHTS)

    assert client.post(f"/api/meetings/{meeting['id']}/summarize").status_code == 200
    # Cached insights make no new call; force=true does.
    assert client.post(f"/api/meetings/{meeting['id']}/summarize").status_code == 200
    assert client.post(f"/api/meetings/{meeting['id']}/summarize?force=true").status_code == 200

    usage = client.get(f"/api/meetings/{meeting['id']}/usage").json()
    assert usage["insights"] == {
        "calls": 2,
        "input_tokens": 2_000,
        "output_tokens": 400,
        "cost_usd": pytest.approx(2 * FAKE_COMPLETION_COST),
        "unpriced_calls": 0,
    }
    assert usage["transcription"]["streams"] == 0
    assert usage["total_cost_usd"] == pytest.approx(2 * FAKE_COMPLETION_COST)
    assert usage["meeting_seconds"] > 0
    assert usage["cost_per_meeting_hour_usd"] is not None


def test_spend_on_a_failed_summary_is_still_recorded(
    client: TestClient, fake_groq: type[FakeGroq]
) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    fake_groq.reset("not json", "still not json")

    assert client.post(f"/api/meetings/{meeting['id']}/summarize").status_code == 502
    usage = client.get(f"/api/meetings/{meeting['id']}/usage").json()
    assert usage["insights"]["calls"] == 2


def test_usage_of_an_unknown_meeting_is_404(client: TestClient) -> None:
    assert client.get("/api/meetings/nope/usage").status_code == 404


def test_deepgram_stream_adds_transcription_usage(
    client: TestClient, fake_deepgram: type[FakeDeepgram], spans: InMemorySpanExporter
) -> None:
    meeting_id = create_meeting(client)["id"]
    with client.websocket_connect(stream_url(meeting_id)) as ws:
        ws.receive_json()
        ws.send_bytes(b"webm-header")
        ws.send_bytes(b"chunk-2")
        ws.send_json({"type": "stop"})
        receive_until(ws, is_status("stopped"))

    usage = client.get(f"/api/meetings/{meeting_id}/usage").json()
    assert usage["transcription"] == {
        "streams": 1,
        "audio_seconds": 3.0,
        "cost_usd": pytest.approx(3.0 / 3600 * 0.47, abs=1e-8),
        "unpriced_streams": 0,
    }
    (span,) = [s for s in spans.get_finished_spans() if s.name == "transcribe"]
    assert span.attributes["meetsense.transcription.mode"] == "deepgram"
    assert span.attributes["meetsense.transcription.audio_seconds"] == 3.0
    assert span.attributes["meetsense.transcription.audio_seconds_reported"] is True
    assert span.attributes["meetsense.transcription.final_segments"] == 1


def test_mock_streams_record_no_usage(client: TestClient) -> None:
    meeting_id = create_meeting(client)["id"]
    with client.websocket_connect(stream_url(meeting_id)) as ws:
        receive_until(ws, is_status("stream_complete"))
    assert client.get(f"/api/meetings/{meeting_id}/usage").json()["transcription"]["streams"] == 0


# --- Aggregation ---------------------------------------------------------------------


def test_cost_per_meeting_hour_uses_the_meeting_length() -> None:
    started = datetime(2026, 10, 23, 9, 0, tzinfo=UTC)
    meeting = Meeting(
        id="m1",
        title="Planning",
        status="ended",
        started_at=started,
        ended_at=started + timedelta(minutes=30),
    )
    events = [
        _event("transcription", 0.2, audio_seconds=1_500),
        _event("transcription", None, audio_seconds=60),
        _event("insights", 0.05, input_tokens=10, output_tokens=5),
    ]

    usage = MeetingUsage.from_events(meeting, events, now=started + timedelta(hours=5))

    assert usage.meeting_seconds == 1_800
    assert usage.transcription.streams == 2
    assert usage.transcription.audio_seconds == 1_560
    assert usage.transcription.unpriced_streams == 1
    assert usage.total_cost_usd == pytest.approx(0.25)
    assert usage.cost_per_meeting_hour_usd == pytest.approx(0.5)


def test_an_active_meeting_is_measured_up_to_now() -> None:
    started = datetime(2026, 10, 23, 9, 0, tzinfo=UTC)
    meeting = Meeting(id="m1", title="Standup", status="active", started_at=started)
    usage = MeetingUsage.from_events(meeting, [], now=started + timedelta(minutes=6))
    assert usage.meeting_seconds == 360
    assert usage.cost_per_meeting_hour_usd == 0
    instant = MeetingUsage.from_events(meeting, [], now=started)
    assert instant.cost_per_meeting_hour_usd is None


async def test_usage_survives_in_postgres(postgres: str) -> None:
    store = smart_meeting_store
    await store.startup()
    try:
        meeting = await store.create_meeting("Retro")
        await store.add_usage(
            _event("insights", None, input_tokens=7).model_copy(update={"meeting_id": meeting.id})
        )
        (stored,) = await store.get_usage(meeting.id)
        assert (stored.input_tokens, stored.cost_usd) == (7, None)
        assert await store.health() == "postgres"
    finally:
        await store.shutdown()


# --- Deepgram duration ---------------------------------------------------------------


async def test_billed_seconds_come_from_deepgram_metadata() -> None:
    async def handler(ws: ServerConnection) -> None:
        async for message in ws:
            if isinstance(message, str) and json.loads(message)["type"] == "CloseStream":
                await ws.send(json.dumps({"type": "Metadata", "duration": 12.34}))
                await ws.close()

    async with deepgram_server(handler) as url:
        streamer = DeepgramStreamer("test-key", url=url)
        await streamer.connect()
        await streamer.send_audio(b"audio")
        await streamer.finish()
        assert [r async for r in streamer.results()] == []
        await streamer.aclose()

    assert streamer.audio_seconds == 12.34
    assert streamer.audio_seconds_reported


async def test_without_metadata_the_connection_time_is_used() -> None:
    async def handler(ws: ServerConnection) -> None:
        await asyncio.sleep(0.1)
        await ws.close()

    async with deepgram_server(handler) as url:
        streamer = DeepgramStreamer("test-key", url=url)
        await streamer.connect()
        with pytest.raises(TranscriptionUnavailableError):
            _ = [r async for r in streamer.results()]
        await streamer.aclose()
        closed = streamer.audio_seconds
        await asyncio.sleep(0.05)

    assert not streamer.audio_seconds_reported
    assert 0.05 < closed < 2
    assert streamer.audio_seconds == closed  # frozen once closed
