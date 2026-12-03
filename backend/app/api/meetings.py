from __future__ import annotations

import asyncio
import hmac
import logging
from datetime import UTC, datetime
from typing import Annotated
from weakref import WeakValueDictionary

from fastapi import APIRouter, BackgroundTasks, Header, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse

from app.core.config import settings
from app.core.rate_limit import limiter
from app.models.schemas import (
    CreateMeetingRequest,
    ExportActionItemsRequest,
    ExportActionItemsResponse,
    ExportedIssue,
    Meeting,
    MeetingInsights,
    MeetingUsage,
    TranscriptSegment,
    UsageEvent,
)
from app.services import github_export
from app.services.ai_service import (
    AINotConfiguredError,
    AIResponseError,
    AIUpstreamError,
    generate_insights,
)
from app.services.smart_meeting_store import smart_meeting_store as meeting_store

logger = logging.getLogger(__name__)

router = APIRouter()

# transcript_segments.sequence is a 32-bit integer column.
MAX_SEQUENCE = 2**31 - 1

# One summarization at a time per meeting, so concurrent requests share one
# model call. Entries disappear once no request holds the lock.
_insight_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
# One GitHub export at a time per meeting, so a double click can't file an
# issue twice before the first request's issues are visible.
_export_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()


def _lock_for(locks: WeakValueDictionary[str, asyncio.Lock], meeting_id: str) -> asyncio.Lock:
    lock = locks.get(meeting_id)
    if lock is None:
        lock = locks[meeting_id] = asyncio.Lock()
    return lock


def _insights_lock(meeting_id: str) -> asyncio.Lock:
    return _lock_for(_insight_locks, meeting_id)


# Meetings whose insights were queued when they ended but not finished yet. The
# id is added before the end response is sent, so a client that asks for the
# insights straight away sees "generating" rather than "none yet".
_queued_insights: set[str] = set()


def _insights_in_progress(meeting_id: str) -> bool:
    lock = _insight_locks.get(meeting_id)
    return meeting_id in _queued_insights or (lock is not None and lock.locked())


class NoTranscriptError(Exception):
    """The meeting has no final segments to summarize."""


async def _generate_and_save(meeting: Meeting, *, force: bool) -> MeetingInsights:
    """Stored insights unless ``force``; otherwise one model call, saved.

    Holds the meeting's insights lock, so a manual request and the automatic
    run at meeting end share one call. Raises NoTranscriptError and the
    ai_service errors.
    """
    async with _insights_lock(meeting.id):
        if not force and (cached := await meeting_store.get_insights(meeting.id)) is not None:
            return cached

        segments = [s for s in await meeting_store.get_segments(meeting.id) if s.is_final]
        if not segments:
            raise NoTranscriptError
        usage: list[UsageEvent] = []
        try:
            insights = await generate_insights(
                meeting_id=meeting.id, meeting_title=meeting.title, segments=segments, usage=usage
            )
        finally:
            await _store_usage(usage)
            # Any finished attempt settles the question a queued run would answer,
            # so a run that never started can't leave /insights at 202.
            _queued_insights.discard(meeting.id)
        return await meeting_store.save_insights(insights)


async def _generate_after_end(meeting: Meeting) -> None:
    """Background job queued by end_meeting. Failures are logged, never raised;
    the user can still generate the insights by hand."""
    try:
        await _generate_and_save(meeting, force=False)
    except NoTranscriptError:
        logger.info("Meeting %s ended without a transcript; no insights generated", meeting.id)
    except (AINotConfiguredError, AIUpstreamError, AIResponseError) as error:
        logger.warning("Automatic insights failed for meeting %s: %s", meeting.id, error)
    except Exception:
        logger.exception("Automatic insights failed for meeting %s", meeting.id)
    finally:
        _queued_insights.discard(meeting.id)


async def _get_meeting_or_404(meeting_id: str) -> Meeting:
    meeting = await meeting_store.get_meeting(meeting_id)
    if meeting is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail=f"Meeting '{meeting_id}' not found.")
    return meeting


@router.post(
    "/meetings",
    response_model=Meeting,
    status_code=status.HTTP_201_CREATED,
    summary="Create a new meeting",
)
@limiter.limit(lambda: settings.create_meeting_rate_limit)
async def create_meeting(request: Request, body: CreateMeetingRequest) -> Meeting:
    """Create a meeting in *active* status. The title is trimmed (1-120 characters)."""
    return await meeting_store.create_meeting(title=body.title)


@router.get("/meetings", response_model=list[Meeting], summary="List meetings, newest first")
async def list_meetings(
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> list[Meeting]:
    return await meeting_store.list_meetings(limit=limit, offset=offset)


@router.get("/meetings/{meeting_id}", response_model=Meeting, summary="Get a meeting by id")
async def get_meeting(meeting_id: str) -> Meeting:
    return await _get_meeting_or_404(meeting_id)


@router.post(
    "/meetings/{meeting_id}/end",
    response_model=Meeting,
    summary="End an active meeting",
    responses={404: {"description": "Unknown meeting"}, 409: {"description": "Already ended"}},
)
async def end_meeting(meeting_id: str, background_tasks: BackgroundTasks) -> Meeting:
    """Mark the meeting ended. With ``AUTO_INSIGHTS_ON_END`` (default on) and AI
    configured, insights are generated in the background after the response."""
    meeting = await _get_meeting_or_404(meeting_id)
    if meeting.status == "ended":
        raise HTTPException(
            status.HTTP_409_CONFLICT, detail=f"Meeting '{meeting_id}' has already ended."
        )
    ended = await meeting_store.end_meeting(meeting_id)
    if ended is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail=f"Meeting '{meeting_id}' not found.")
    if settings.auto_insights_on_end and settings.ai_configured:
        _queued_insights.add(meeting_id)
        background_tasks.add_task(_generate_after_end, ended)
    return ended


@router.get(
    "/meetings/{meeting_id}/transcript",
    response_model=list[TranscriptSegment],
    summary="Get the stored transcript, in order",
)
async def get_transcript(
    meeting_id: str,
    after_sequence: Annotated[
        int,
        Query(
            ge=0,
            le=MAX_SEQUENCE,
            description=(
                "Only segments numbered above this; a live client sends the last sequence "
                "it holds to fetch the finals it missed."
            ),
        ),
    ] = 0,
) -> list[TranscriptSegment]:
    """Final segments in sequence order, all of them or those after ``after_sequence``."""
    segments = await meeting_store.get_transcript(meeting_id, after_sequence=after_sequence)
    if segments is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail=f"Meeting '{meeting_id}' not found.")
    return segments


@router.post(
    "/meetings/{meeting_id}/summarize",
    response_model=MeetingInsights,
    summary="Generate AI insights for a meeting",
    responses={
        400: {"description": "The meeting has no transcript yet"},
        404: {"description": "Unknown meeting"},
        429: {"description": "Rate limited"},
        502: {"description": "The AI provider failed or returned unusable output"},
        503: {"description": "AI insights are not configured"},
    },
)
@limiter.limit("5/minute")
async def summarize_meeting(
    request: Request,
    meeting_id: str,
    force: Annotated[bool, Query(description="Regenerate even if insights exist")] = False,
) -> MeetingInsights:
    """Summary, action items, decisions, open questions and a follow-up email.

    Returns the stored insights unless ``force=true``.
    """
    meeting = await _get_meeting_or_404(meeting_id)
    try:
        return await _generate_and_save(meeting, force=force)
    except NoTranscriptError:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, detail="No transcript available to summarize."
        ) from None
    except AINotConfiguredError:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="AI insights are not configured on this server.",
        ) from None
    except (AIUpstreamError, AIResponseError) as error:
        logger.warning("Insight generation failed for meeting %s: %s", meeting_id, error)
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            detail="The AI service could not generate insights. Please try again.",
        ) from None


async def _store_usage(events: list[UsageEvent]) -> None:
    """Record billed calls; a failure to record must not fail the request."""
    for event in events:
        try:
            await meeting_store.add_usage(event)
        except Exception:
            logger.exception("Could not record usage for meeting %s", event.meeting_id)


@router.get(
    "/meetings/{meeting_id}/insights",
    response_model=MeetingInsights,
    summary="Get stored AI insights",
    responses={
        202: {"description": "Insights are being generated; ask again shortly"},
        404: {"description": "Unknown meeting, or no insights yet"},
    },
)
async def get_insights(meeting_id: str) -> MeetingInsights | JSONResponse:
    """The stored insights. While this process is generating them and none are
    stored yet (after the meeting ended, or during a summarize request), 202
    ``{"status": "generating"}``."""
    await _get_meeting_or_404(meeting_id)
    insights = await meeting_store.get_insights(meeting_id)
    if insights is None and _insights_in_progress(meeting_id):
        return JSONResponse({"status": "generating"}, status_code=status.HTTP_202_ACCEPTED)
    if insights is None:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            detail=f"No insights found for meeting '{meeting_id}'. Call POST /summarize first.",
        )
    return insights


@router.post(
    "/meetings/{meeting_id}/action-items/github-issues",
    response_model=ExportActionItemsResponse,
    summary="Export approved action items as GitHub issues",
    responses={
        401: {"description": "Missing or wrong X-Export-Key"},
        404: {"description": "Unknown meeting, or no insights yet"},
        422: {"description": "An item index is out of range"},
        429: {"description": "Rate limited"},
        502: {"description": "GitHub failed; retrying is safe"},
        503: {"description": "GitHub export is not configured"},
    },
)
@limiter.limit("5/minute")
async def export_action_items(
    request: Request,
    meeting_id: str,
    body: ExportActionItemsRequest,
    x_export_key: Annotated[str, Header(description="Must equal GITHUB_EXPORT_KEY")] = "",
) -> ExportActionItemsResponse:
    """File one issue per selected action item in ``GITHUB_REPOSITORY``.

    Items exported before (by any earlier call) are returned with
    ``created: false`` instead of being filed again.
    """
    if not settings.github_export_configured:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="GitHub export is not configured on this server.",
        )
    if not hmac.compare_digest(x_export_key.encode(), settings.github_export_key.encode()):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, detail="Invalid export key.")

    meeting = await _get_meeting_or_404(meeting_id)
    insights = await meeting_store.get_insights(meeting_id)
    if insights is None:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            detail=f"No insights found for meeting '{meeting_id}'. Call POST /summarize first.",
        )
    count = len(insights.action_items)
    if bad := sorted({i for i in body.items if i >= count}):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"items: indexes {bad} are out of range; the meeting has {count} action items.",
        )
    # Keep the caller's order and drop repeated indexes.
    selected = [insights.action_items[i] for i in dict.fromkeys(body.items)]

    async with _lock_for(_export_locks, meeting_id):
        try:
            issues = await github_export.export_action_items(meeting, selected)
        except github_export.GitHubExportError as error:
            logger.warning("GitHub export failed for meeting %s: %s", meeting_id, error)
            raise HTTPException(
                status.HTTP_502_BAD_GATEWAY,
                detail="GitHub did not accept the export. Retrying will not create duplicates.",
            ) from None
    return ExportActionItemsResponse(
        repository=settings.github_repository,
        issues=[ExportedIssue(**vars(issue)) for issue in issues],
    )


@router.get(
    "/meetings/{meeting_id}/usage",
    response_model=MeetingUsage,
    summary="Provider usage and estimated cost of a meeting",
)
async def get_usage(meeting_id: str) -> MeetingUsage:
    """Deepgram audio streamed and Groq tokens used, with estimated cost per meeting-hour.

    Costs are estimates from the configured prices; calls without a price are
    counted as unpriced and left out of the totals.
    """
    meeting = await _get_meeting_or_404(meeting_id)
    events = await meeting_store.get_usage(meeting_id)
    return MeetingUsage.from_events(meeting, events, now=datetime.now(UTC))
