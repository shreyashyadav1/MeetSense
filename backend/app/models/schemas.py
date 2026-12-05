from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

MeetingStatus = Literal["active", "ended"]

TITLE_MAX_LENGTH = 120
EXPORT_MAX_ITEMS = 20


class Meeting(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    title: str
    status: MeetingStatus
    started_at: datetime
    ended_at: datetime | None = None


class CreateMeetingRequest(BaseModel):
    title: Annotated[
        str,
        StringConstraints(strip_whitespace=True, min_length=1, max_length=TITLE_MAX_LENGTH),
    ]


class TranscriptSegment(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    meeting_id: str
    sequence: int = Field(
        description=(
            "Per-meeting order of final segments (1, 2, 3, ...), stable across reconnects. "
            "An interim segment carries the number its final version will get."
        )
    )
    speaker: str
    text: str
    timestamp: float = Field(description="Seconds since the meeting started.")
    confidence: float
    is_final: bool = True


class MeetingInsights(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    meeting_id: str
    summary: str
    action_items: list[str] = Field(default_factory=list)
    decisions: list[str] = Field(default_factory=list)
    questions_raised: list[str] = Field(default_factory=list)
    follow_up_email: str
    generated_at: datetime


class ExportActionItemsRequest(BaseModel):
    items: list[Annotated[int, Field(ge=0)]] = Field(
        min_length=1,
        max_length=EXPORT_MAX_ITEMS,
        description="Indexes into the meeting's action_items: the ones approved for export.",
    )


class ExportedIssue(BaseModel):
    action_item: str
    number: int
    url: str
    created: bool = Field(description="False when an earlier export already filed this item.")


class ExportActionItemsResponse(BaseModel):
    repository: str
    issues: list[ExportedIssue]


class HealthResponse(BaseModel):
    status: Literal["ok", "degraded"]
    database: Literal["postgres", "memory", "unavailable"]
    redis: Literal["connected", "unavailable"]
    transcription: Literal["deepgram", "mock"]
    ai: Literal["configured", "not_configured"]
    # Whether action items can be filed as GitHub issues (docs/GITHUB_EXPORT.md).
    github_export: Literal["configured", "not_configured"]


UsageKind = Literal["transcription", "insights"]


class UsageEvent(BaseModel):
    """One billed provider call: a Deepgram stream or a Groq completion."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    meeting_id: str
    kind: UsageKind
    provider: str
    model: str
    audio_seconds: float = 0.0
    input_tokens: int = 0
    output_tokens: int = 0
    cost_usd: float | None = Field(
        description="Estimated cost in USD; null when the provider's price is not configured."
    )
    created_at: datetime


class TranscriptionUsage(BaseModel):
    streams: int = 0
    audio_seconds: float = 0.0
    cost_usd: float = 0.0
    unpriced_streams: int = 0


class InsightsUsage(BaseModel):
    calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cost_usd: float = 0.0
    unpriced_calls: int = 0


class MeetingUsage(BaseModel):
    meeting_id: str
    meeting_seconds: float = Field(
        description="Wall-clock length of the meeting, up to now if it is still active."
    )
    transcription: TranscriptionUsage
    insights: InsightsUsage
    total_cost_usd: float = Field(description="Priced calls only; see the unpriced counters.")
    cost_per_meeting_hour_usd: float | None = Field(
        description="total_cost_usd scaled to one hour of meeting time; null for a 0 s meeting."
    )

    @classmethod
    def from_events(cls, meeting: Meeting, events: list[UsageEvent], now: datetime) -> MeetingUsage:
        transcription = TranscriptionUsage()
        insights = InsightsUsage()
        for event in events:
            if event.kind == "transcription":
                transcription.streams += 1
                transcription.audio_seconds += event.audio_seconds
                if event.cost_usd is None:
                    transcription.unpriced_streams += 1
                else:
                    transcription.cost_usd += event.cost_usd
            else:
                insights.calls += 1
                insights.input_tokens += event.input_tokens
                insights.output_tokens += event.output_tokens
                if event.cost_usd is None:
                    insights.unpriced_calls += 1
                else:
                    insights.cost_usd += event.cost_usd
        transcription.audio_seconds = round(transcription.audio_seconds, 3)
        transcription.cost_usd = round(transcription.cost_usd, 8)
        insights.cost_usd = round(insights.cost_usd, 8)
        total = round(transcription.cost_usd + insights.cost_usd, 8)
        end = meeting.ended_at or now
        seconds = max(0.0, (end - meeting.started_at).total_seconds())
        return cls(
            meeting_id=meeting.id,
            meeting_seconds=round(seconds, 3),
            transcription=transcription,
            insights=insights,
            total_cost_usd=total,
            cost_per_meeting_hour_usd=round(total * 3600 / seconds, 8) if seconds > 0 else None,
        )
