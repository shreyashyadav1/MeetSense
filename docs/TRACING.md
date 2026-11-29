# Tracing and cost per meeting

The backend creates an OpenTelemetry trace for every HTTP request, a span for
every live transcription stream and every Groq completion, and keeps a ledger
of billed provider calls per meeting. `GET /api/meetings/{id}/usage` turns the
ledger into an estimated cost per meeting-hour.

Code: `backend/app/core/tracing.py` (setup, request middleware, prices),
`app/services/ai_service.py` (Groq spans), `app/services/transcription_hub.py`
(stream spans and Deepgram usage).

## Spans

| Span | Kind | Attributes |
| --- | --- | --- |
| `GET /api/meetings/{meeting_id}` (one per HTTP request, named after the route) | server | `http.request.method`, `http.route`, `url.path`, `http.response.status_code`; error status on 5xx |
| `chat openai/gpt-oss-120b` (one per completion) | client | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.request.temperature`, `gen_ai.request.max_tokens`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `meetsense.llm.cost_usd`, `meetsense.llm.duration_ms`, `meetsense.meeting_id` |
| `transcribe` (one per live stream, from the first audio frame to the flush) | internal | `meetsense.meeting_id`, `meetsense.transcription.mode`, `meetsense.transcription.final_segments`; for Deepgram also `meetsense.transcription.audio_seconds`, `meetsense.transcription.audio_seconds_reported`, `meetsense.transcription.cost_usd`; error status when the stream fails |

- A request with a W3C `traceparent` header continues the caller's trace.
- Every HTTP response carries an `X-Trace-Id` header (exposed to browsers
  through CORS), so a slow or failed request can be found in the trace backend.
- A summary request's completions are children of its request span. A failed
  Groq call is an error span with the exception recorded.
- WebSocket connections have no request span; each transcription stream is a
  trace of its own.

## Usage ledger

Each billed call adds a row to `usage_events` (migration `0002`): kind
(`transcription` or `insights`), provider, model, audio seconds or tokens, and
the estimated cost. Rows are only ever inserted, so concurrent streams and
summaries never overwrite each other; totals are summed when read.

- **Deepgram:** one row per stream. The audio duration is the `duration` in
  Deepgram's closing `Metadata` message, which is what Deepgram bills. A
  stream that ends without one (a dropped connection) falls back to the time
  the connection was open, an upper bound;
  `meetsense.transcription.audio_seconds_reported` on the span says which was
  used.
- **Groq:** one row per completion that Groq answered, including the first
  attempt when the reply had to be retried and calls whose output was finally
  unusable (the request returns 502, but Groq still billed for it). Cached
  insights make no call.
- Mock transcription makes no provider calls and records nothing.

```http
GET /api/meetings/{id}/usage
```

```json
{
  "meeting_id": "…",
  "meeting_seconds": 1800.0,
  "transcription": {"streams": 2, "audio_seconds": 1560.0, "cost_usd": 0.2, "unpriced_streams": 1},
  "insights": {"calls": 1, "input_tokens": 10, "output_tokens": 5, "cost_usd": 0.05, "unpriced_calls": 0},
  "total_cost_usd": 0.25,
  "cost_per_meeting_hour_usd": 0.5
}
```

(Illustrative numbers from the unit test, not a measurement.)

- `meeting_seconds` is the wall-clock length of the meeting (`ended_at`, or
  now while it is active). `cost_per_meeting_hour_usd` scales the total to one
  hour of meeting time; it is null for a meeting of 0 seconds.
- Calls without a configured price are counted under `unpriced_*` and left out
  of the totals, so a partial total is never mistaken for a complete one.

## Prices

Costs are estimates from the prices in settings, not from provider invoices.

| Variable | Default | Source |
| --- | --- | --- |
| `GROQ_INPUT_USD_PER_MTOK`, `GROQ_OUTPUT_USD_PER_MTOK` | `0.15`, `0.60` | Groq list price of `openai/gpt-oss-120b` (https://console.groq.com/docs/models, checked 2026-10-10). Update with `GROQ_MODEL`. |
| `DEEPGRAM_USD_PER_AUDIO_HOUR` | `0.47` | Deepgram pay-as-you-go: Nova-2 streaming $0.35/h plus diarization $0.12/h (https://deepgram.com/pricing, checked 2026-10-23). |

An empty value means the price is unknown; those calls are then unpriced.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `TRACING_ENABLED` | `false` | Export spans over OTLP gRPC. Spans and trace ids exist either way; nothing leaves the process unless this is on. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4317` | Jaeger, Grafana Tempo or an OpenTelemetry Collector |
| `OTEL_SERVICE_NAME` | `meetsense-api` | `service.name` on exported spans |

## Viewing traces locally

```bash
docker run --rm -p 16686:16686 -p 4317:4317 jaegertracing/all-in-one:1.62.0
TRACING_ENABLED=true uvicorn main:app --reload   # from backend/
```

Record a meeting and generate its insights, then open http://localhost:16686
and pick the `meetsense-api` service.

## Tests

`backend/tests/test_tracing.py`: request spans (route names, traceparent,
`X-Trace-Id`, CORS exposure), Groq spans and usage (retries, failures,
unpriced models), Deepgram usage from a fake stream and from the `Metadata`
duration of a local stand-in for Deepgram, the usage endpoint, the
cost-per-hour arithmetic, and the ledger in PostgreSQL.
