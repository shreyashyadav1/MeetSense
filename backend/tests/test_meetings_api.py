from __future__ import annotations

from typing import Any

import groq
import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.models.schemas import TranscriptSegment
from app.services.smart_meeting_store import DatabaseUnavailableError, smart_meeting_store
from tests.fakes import GROQ_REQUEST, VALID_INSIGHTS, FakeGroq


def create_meeting(client: TestClient, title: str = "Weekly sync") -> dict[str, Any]:
    response = client.post("/api/meetings", json={"title": title})
    assert response.status_code == 201, response.text
    return response.json()


def seed_transcript(client: TestClient, meeting_id: str, count: int = 3) -> None:
    for sequence in range(1, count + 1):
        segment = TranscriptSegment(
            id=f"seg-{sequence}",
            meeting_id=meeting_id,
            sequence=sequence,
            speaker="Speaker 1",
            text=f"Point number {sequence}.",
            timestamp=float(sequence),
            confidence=0.9,
        )
        client.portal.call(smart_meeting_store.add_segment, segment)


# --- Meetings --------------------------------------------------------------------


def test_create_meeting_trims_the_title(client: TestClient) -> None:
    meeting = create_meeting(client, "  Design review  ")
    assert meeting["title"] == "Design review"
    assert meeting["status"] == "active"
    assert meeting["ended_at"] is None
    assert set(meeting) == {"id", "title", "status", "started_at", "ended_at"}


@pytest.mark.parametrize("title", ["", "   ", "x" * 121, "x" * 256])
def test_invalid_titles_are_rejected(client: TestClient, title: str) -> None:
    response = client.post("/api/meetings", json={"title": title})
    assert response.status_code == 422
    body = response.json()
    assert isinstance(body["detail"], str)
    assert body["detail"].startswith("title:")
    assert body["errors"][0]["loc"] == ["body", "title"]


def test_a_120_character_title_is_accepted(client: TestClient) -> None:
    assert create_meeting(client, "x" * 120)["title"] == "x" * 120


def test_list_meetings_is_newest_first_and_paginated(client: TestClient) -> None:
    ids = [create_meeting(client, f"Meeting {n}")["id"] for n in range(5)]
    newest_first = list(reversed(ids))

    assert [m["id"] for m in client.get("/api/meetings").json()] == newest_first
    page = client.get("/api/meetings", params={"limit": 2, "offset": 1}).json()
    assert [m["id"] for m in page] == newest_first[1:3]
    assert client.get("/api/meetings", params={"offset": 10}).json() == []


@pytest.mark.parametrize("params", [{"limit": 0}, {"limit": 101}, {"offset": -1}])
def test_list_meetings_rejects_bad_pagination(client: TestClient, params: dict[str, int]) -> None:
    assert client.get("/api/meetings", params=params).status_code == 422


def test_get_meeting(client: TestClient) -> None:
    meeting = create_meeting(client)
    assert client.get(f"/api/meetings/{meeting['id']}").json() == meeting
    missing = client.get("/api/meetings/nope")
    assert missing.status_code == 404
    assert missing.json() == {"detail": "Meeting 'nope' not found."}


def test_end_meeting(client: TestClient) -> None:
    meeting = create_meeting(client)
    ended = client.post(f"/api/meetings/{meeting['id']}/end")
    assert ended.status_code == 200
    assert ended.json()["status"] == "ended"
    assert ended.json()["ended_at"] is not None

    assert client.post(f"/api/meetings/{meeting['id']}/end").status_code == 409
    assert client.post("/api/meetings/nope/end").status_code == 404


def test_transcript(client: TestClient) -> None:
    meeting = create_meeting(client)
    assert client.get(f"/api/meetings/{meeting['id']}/transcript").json() == []
    seed_transcript(client, meeting["id"], count=2)
    transcript = client.get(f"/api/meetings/{meeting['id']}/transcript").json()
    assert [s["sequence"] for s in transcript] == [1, 2]
    assert client.get("/api/meetings/nope/transcript").status_code == 404


def test_transcript_after_a_sequence_returns_only_later_segments(client: TestClient) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"], count=5)
    url = f"/api/meetings/{meeting['id']}/transcript"

    def sequences(after: int) -> list[int]:
        response = client.get(url, params={"after_sequence": after})
        assert response.status_code == 200, response.text
        return [s["sequence"] for s in response.json()]

    assert sequences(0) == [1, 2, 3, 4, 5]
    assert sequences(2) == [3, 4, 5]
    assert sequences(5) == []
    assert sequences(99) == []
    assert sequences(2**31 - 1) == []
    for bad in (-1, 2**31):  # outside the 32-bit sequence column
        assert client.get(url, params={"after_sequence": bad}).status_code == 422
    assert client.get(url, params={"after_sequence": "two"}).status_code == 422


# --- Insights --------------------------------------------------------------------


def test_summarize_unknown_meeting(client: TestClient) -> None:
    assert client.post("/api/meetings/nope/summarize").status_code == 404


def test_summarize_without_a_transcript_is_a_client_error(
    client: TestClient, fake_groq: type[FakeGroq]
) -> None:
    meeting = create_meeting(client)
    response = client.post(f"/api/meetings/{meeting['id']}/summarize")
    assert response.status_code == 400
    assert response.json() == {"detail": "No transcript available to summarize."}
    assert fake_groq.requests_made() == []


def test_summarize_without_groq_key_is_unavailable(client: TestClient) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    response = client.post(f"/api/meetings/{meeting['id']}/summarize")
    assert response.status_code == 503
    assert response.json() == {"detail": "AI insights are not configured on this server."}


def test_summarize_caches_and_force_regenerates(
    client: TestClient, fake_groq: type[FakeGroq]
) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    fake_groq.reset(VALID_INSIGHTS, {**VALID_INSIGHTS, "summary": "Regenerated summary."})
    url = f"/api/meetings/{meeting['id']}/summarize"

    first = client.post(url)
    assert first.status_code == 200
    assert first.json()["summary"] == VALID_INSIGHTS["summary"]
    assert first.json()["action_items"] == VALID_INSIGHTS["action_items"]

    cached = client.post(url)
    assert cached.json() == first.json()
    assert len(fake_groq.requests_made()) == 1

    forced = client.post(url, params={"force": "true"})
    assert forced.status_code == 200
    assert forced.json()["summary"] == "Regenerated summary."
    assert len(fake_groq.requests_made()) == 2
    assert client.get(f"/api/meetings/{meeting['id']}/insights").json() == forced.json()


def test_get_insights_before_summarize_is_404(client: TestClient) -> None:
    meeting = create_meeting(client)
    assert client.get(f"/api/meetings/{meeting['id']}/insights").status_code == 404


# The TestClient runs background tasks before it returns the response, so the
# insights queued by /end are already stored when the call comes back.


def test_ending_a_meeting_generates_insights(client: TestClient, fake_groq: type[FakeGroq]) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    fake_groq.reset(VALID_INSIGHTS)

    assert client.post(f"/api/meetings/{meeting['id']}/end").status_code == 200

    assert len(fake_groq.requests_made()) == 1
    insights = client.get(f"/api/meetings/{meeting['id']}/insights")
    assert insights.status_code == 200
    assert insights.json()["summary"] == VALID_INSIGHTS["summary"]
    # A later summarize returns the stored insights without another model call.
    summarize = client.post(f"/api/meetings/{meeting['id']}/summarize")
    assert summarize.json() == insights.json()
    assert len(fake_groq.requests_made()) == 1
    usage = client.get(f"/api/meetings/{meeting['id']}/usage").json()
    assert usage["insights"]["calls"] == 1


def test_ending_a_meeting_keeps_existing_insights(
    client: TestClient, fake_groq: type[FakeGroq]
) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    fake_groq.reset(VALID_INSIGHTS)
    first = client.post(f"/api/meetings/{meeting['id']}/summarize").json()

    client.post(f"/api/meetings/{meeting['id']}/end")

    assert len(fake_groq.requests_made()) == 1
    assert client.get(f"/api/meetings/{meeting['id']}/insights").json() == first


def test_ending_without_a_transcript_skips_insights(
    client: TestClient, fake_groq: type[FakeGroq]
) -> None:
    meeting = create_meeting(client)
    assert client.post(f"/api/meetings/{meeting['id']}/end").status_code == 200
    assert fake_groq.requests_made() == []
    assert client.get(f"/api/meetings/{meeting['id']}/insights").status_code == 404


def test_ending_without_groq_key_skips_insights(client: TestClient) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    assert client.post(f"/api/meetings/{meeting['id']}/end").status_code == 200
    assert client.get(f"/api/meetings/{meeting['id']}/insights").status_code == 404


def test_automatic_insights_can_be_turned_off(
    client: TestClient, fake_groq: type[FakeGroq], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "auto_insights_on_end", False)
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    assert client.post(f"/api/meetings/{meeting['id']}/end").status_code == 200
    assert fake_groq.requests_made() == []
    assert client.get(f"/api/meetings/{meeting['id']}/insights").status_code == 404


def test_automatic_insights_failure_leaves_the_meeting_ended(
    client: TestClient, fake_groq: type[FakeGroq]
) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    fake_groq.reset(groq.APIConnectionError(message="upstream down", request=GROQ_REQUEST))

    ended = client.post(f"/api/meetings/{meeting['id']}/end")

    assert ended.status_code == 200
    assert ended.json()["status"] == "ended"
    assert client.get(f"/api/meetings/{meeting['id']}/insights").status_code == 404
    # The user can still generate them by hand.
    fake_groq.reset(VALID_INSIGHTS)
    assert client.post(f"/api/meetings/{meeting['id']}/summarize").status_code == 200


def test_get_insights_is_202_while_generating(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.api import meetings

    meeting = create_meeting(client)
    monkeypatch.setattr(meetings, "_queued_insights", {meeting["id"]})

    response = client.get(f"/api/meetings/{meeting['id']}/insights")

    assert response.status_code == 202
    assert response.json() == {"status": "generating"}


def test_get_insights_is_202_while_a_summarize_holds_the_lock(client: TestClient) -> None:
    from app.api import meetings

    meeting = create_meeting(client)

    async def held() -> bool:
        async with meetings._insights_lock(meeting["id"]):
            return meetings._insights_in_progress(meeting["id"])

    assert client.portal.call(held) is True
    assert meetings._insights_in_progress(meeting["id"]) is False


@pytest.mark.parametrize(
    "replies",
    [
        [groq.APIConnectionError(message="secret upstream detail", request=GROQ_REQUEST)],
        ["not json at all", '{"summary": "secret upstream detail"}'],
    ],
    ids=["provider-error", "invalid-output-twice"],
)
def test_summarize_upstream_failures_are_bad_gateway(
    client: TestClient, fake_groq: type[FakeGroq], replies: list[Any]
) -> None:
    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    fake_groq.reset(*replies)
    response = client.post(f"/api/meetings/{meeting['id']}/summarize")
    assert response.status_code == 502
    assert response.json() == {
        "detail": "The AI service could not generate insights. Please try again."
    }
    assert "secret" not in response.text


# --- Cross-cutting ---------------------------------------------------------------


def test_rate_limit_answers_with_detail_and_retry_after(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.core.rate_limit import limiter

    monkeypatch.setattr(limiter, "enabled", True)
    for _ in range(20):
        create_meeting(client)
    limited = client.post("/api/meetings", json={"title": "One too many"})
    assert limited.status_code == 429
    assert limited.json()["detail"].startswith("Rate limit exceeded: 20 per 1 minute")
    assert int(limited.headers["Retry-After"]) >= 1


def test_rate_limit_is_configurable(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """Raised via CREATE_MEETING_RATE_LIMIT so a local load test can provision meetings fast."""
    from app.core.rate_limit import limiter

    monkeypatch.setattr(limiter, "enabled", True)
    monkeypatch.setattr(settings, "create_meeting_rate_limit", "2/minute")
    create_meeting(client)
    create_meeting(client)
    limited = client.post("/api/meetings", json={"title": "One too many"})
    assert limited.status_code == 429
    assert limited.json()["detail"].startswith("Rate limit exceeded: 2 per 1 minute")


def test_the_app_and_routers_share_one_limiter() -> None:
    from app.api import meetings
    from app.main import app

    assert app.state.limiter is meetings.limiter


def test_unhandled_errors_return_json_without_details(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.main import app

    async def broken(meeting_id: str) -> None:
        raise RuntimeError("secret internal detail")

    monkeypatch.setattr(smart_meeting_store, "get_meeting", broken)
    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.get("/api/meetings/anything")
    assert response.status_code == 500
    assert response.json() == {"detail": "Internal server error."}


def test_database_outage_without_fallback_is_503(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def unavailable(meeting_id: str) -> None:
        raise DatabaseUnavailableError("PostgreSQL is unavailable")

    monkeypatch.setattr(smart_meeting_store, "get_meeting", unavailable)
    response = client.get("/api/meetings/anything")
    assert response.status_code == 503
    assert response.json() == {"detail": "The database is unavailable. Please try again."}


def test_a_finished_summarize_clears_a_stale_queued_run(
    client: TestClient, fake_groq: type[FakeGroq], monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.api import meetings

    meeting = create_meeting(client)
    seed_transcript(client, meeting["id"])
    monkeypatch.setattr(meetings, "_queued_insights", {meeting["id"]})
    fake_groq.reset(groq.APIConnectionError(message="upstream down", request=GROQ_REQUEST))

    assert client.post(f"/api/meetings/{meeting['id']}/summarize").status_code == 502

    assert client.get(f"/api/meetings/{meeting['id']}/insights").status_code == 404
