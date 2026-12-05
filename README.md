<p align="center"><img src="frontend/public/apple-touch-icon.png" width="96" alt="MeetSense AI app icon"></p>

# MeetSense AI

[![Backend CI](https://github.com/shreyashyadav1/MeetSense/actions/workflows/backend-ci.yml/badge.svg?branch=master)](https://github.com/shreyashyadav1/MeetSense/actions/workflows/backend-ci.yml) [![Frontend CI](https://github.com/shreyashyadav1/MeetSense/actions/workflows/frontend-ci.yml/badge.svg?branch=master)](https://github.com/shreyashyadav1/MeetSense/actions/workflows/frontend-ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Meetings produce decisions and follow-ups that are easy to lose: whoever takes notes can't fully take part, and the notes are rarely complete. MeetSense records a meeting in the browser and streams the audio over a WebSocket to a FastAPI backend, which transcribes it live with Deepgram's nova-2 model (interim results and speaker diarization), pushes the transcript to everyone watching the meeting as it is spoken, and stores it in PostgreSQL. Once the meeting has ended, one click asks an LLM on Groq (`openai/gpt-oss-120b` by default) for a summary, action items, decisions, open questions and a follow-up email draft, and the action items you approve can be filed as GitHub Issues without duplicates. Without API keys it runs in demo mode, sending a scripted transcript through the same streaming pipeline.

> [!NOTE]
> **Live demo:** the hosted backend is offline for now and will be restored. Until then the frontend at [meet-sense.vercel.app](https://meet-sense.vercel.app) says that the demo server is offline instead of loading meetings. To try MeetSense, [run it locally](#running-locally); [demo mode](#demo-mode) needs no API keys, database or Redis.

![Live meeting room in demo mode: three final lines in each speaker's colour, a fourth still being transcribed, and the recording rail with the speakers' shares of the talk](docs/screenshots/meeting-room.png)

*Live meeting room in demo mode: each speaker's lines in their own colour, the line still being spoken marked Transcribing until it is final (its speaker is assigned then), and the rail with the recorder, each speaker's share of the talk and End meeting.*

## Contents

- [Screenshots](#screenshots)
- [Architecture](#architecture)
- [Streaming protocol (v2)](#streaming-protocol-v2)
- [Design decisions and trade-offs](#design-decisions-and-trade-offs)
- [Performance](#performance)
- [Evaluation](#evaluation)
- [Tech stack](#tech-stack)
- [Running locally](#running-locally)
- [Configuration](#configuration)
- [API](#api)
- [Testing and CI](#testing-and-ci)
- [Project layout](#project-layout)
- [Limitations and next steps](#limitations-and-next-steps)
- [License](#license)

## Screenshots

Captured from a local run of `master` in demo mode (2026-11-28) and driven through the real UI in headless Chrome with a fake microphone, so the transcript is the scripted sample streamed through the real pipeline, not speech-to-text. Insights need a Groq key, so the details page shows the insights panel before generation.

| Dashboard | Meeting details |
| --- | --- |
| ![Meetings page: one meeting in progress with a Rejoin link, and two that ended today with their lengths](docs/screenshots/dashboard.png) | ![Meeting details: the stored transcript in sequence order, the Generate insights button, and the meeting's start time, length and speaker shares](docs/screenshots/meeting-detail.png) |
| Meetings, newest first, refreshed every 10 s; the one in progress can be rejoined. | The stored transcript in sequence order, the insights panel before generation, and each speaker's share of the meeting. |

## Architecture

```mermaid
flowchart TB
    rec["Browser: MediaRecorder<br/>WebM/Opus, 250 ms chunks"]
    ws["FastAPI WebSocket<br/>/ws/meetings/{id}/stream"]
    stt["Deepgram nova-2<br/>or scripted mock"]
    hub["Per-meeting session hub<br/>sequence numbers, fan-out"]
    viewers["Viewers<br/>every socket on the meeting"]
    redis[("Redis pub/sub<br/>relay across instances")]
    pg[("PostgreSQL<br/>SQLAlchemy async, Alembic")]
    details["Browser: meeting details"]
    rest["FastAPI REST<br/>POST /api/meetings/{id}/summarize"]
    groq["Groq LLM, JSON mode<br/>gpt-oss-120b by default"]
    gh["GitHub Issues API<br/>one repository, fine-grained token"]

    rec -- "audio frames, v2 protocol" --> ws
    ws -- "recorder's audio" --> stt
    stt -- "interim and final results" --> hub
    hub -- "status, transcript, error" --> viewers
    hub -. "publish and subscribe" .-> redis
    hub -- "final segments" --> pg
    details -- "end meeting, insights" --> rest
    rest -- "stored transcript" --> groq
    rest -- "transcript and insights" --> pg
    rest -- "approved action items" --> gh
```

1. **Capture.** The browser records the microphone with MediaRecorder (WebM/Opus, one chunk every 250 ms) and sends each chunk as a binary frame on `/ws/meetings/{id}/stream`.
2. **Transcribe.** The first socket to send audio owns the meeting's transcription source: a Deepgram nova-2 stream opened on its first frame or, in demo mode, the scripted mock, started as soon as a socket connects. Every other socket on the meeting is a viewer.
3. **Number, store, fan out.** The meeting's session gives each final result the next per-meeting sequence number, converts timestamps to seconds since the meeting started, stores final segments and queues every message to every socket on the meeting, in the same order. Each socket's queue is bounded, so a viewer that reads too slowly is cut off instead of growing server memory; like any viewer whose socket drops, it catches up from the stored transcript when it reconnects (see [Design decisions](#design-decisions-and-trade-offs)).
4. **Relay.** When Redis is reachable, the session also publishes on `meeting:{id}:segments` and delivers what other backend instances publish there. Without Redis, fan-out stays in process.
5. **Summarize at meeting end.** Ending a meeting queues insight generation as a background task (`AUTO_INSIGHTS_ON_END`, on by default when `GROQ_API_KEY` is set). It sends the stored transcript to Groq in JSON mode, validates the reply and saves it; while it runs, `GET /api/meetings/{id}/insights` answers 202 and the details page shows progress. `POST /api/meetings/{id}/summarize` does the same on request. Later calls return the saved insights unless `?force=true` (the Regenerate button).
6. **Export.** `POST /api/meetings/{id}/action-items/github-issues` files the action items chosen by index as issues in one GitHub repository, reusing any issue an earlier export already filed for the same item. In the app, you tick the items in the insights panel and enter the export key once per tab; each filed item then links to its issue. Setup and error codes: [docs/GITHUB_EXPORT.md](docs/GITHUB_EXPORT.md).
7. **Trace and meter.** Every request, live transcription stream and Groq completion gets an OpenTelemetry span (OTLP export is opt-in with `TRACING_ENABLED`; a caller's `traceparent` is continued and the trace id comes back in `X-Trace-Id`). Each billed provider call is appended to a usage ledger, and `GET /api/meetings/{id}/usage` returns audio seconds, tokens and an estimated cost per meeting-hour from configurable prices. Details: [docs/TRACING.md](docs/TRACING.md).

PostgreSQL is reached through SQLAlchemy 2.0 async with asyncpg, and its schema is managed by Alembic migrations that the backend applies on startup. Without `DATABASE_URL`, or while PostgreSQL is unreachable (by default), an in-memory store serves requests.

| Table | Contents |
| --- | --- |
| `meetings` | `id`, `title`, `status` (`active` or `ended`), `started_at` (indexed), `ended_at` |
| `transcript_segments` | `id`, `meeting_id`, `sequence`, `speaker`, `text`, `timestamp` (seconds since the meeting started), `confidence`, `is_final`; unique on (`meeting_id`, `sequence`) |
| `meeting_insights` | one row per meeting: `summary`, `action_items`, `decisions`, `questions_raised` (JSON lists), `follow_up_email`, `generated_at`; replaced on regenerate |
| `usage_events` | append-only ledger of billed provider calls: `meeting_id`, `kind` (`transcription` or `insights`), `provider`, `model`, `audio_seconds`, `input_tokens`, `output_tokens`, `cost_usd` (null when unpriced) |

## Streaming protocol (v2)

Each open meeting tab holds one WebSocket at `/ws/meetings/{id}/stream`: binary frames carry audio, text frames carry JSON. The server's message models are in [`backend/app/models/ws.py`](backend/app/models/ws.py) and the browser's parser is in [`frontend/src/services/protocol.ts`](frontend/src/services/protocol.ts).

| Direction | Message | Meaning |
| --- | --- | --- |
| client → server | binary frame | MediaRecorder audio (WebM/Opus or Ogg), sent only after `connected` |
| client → server | `{"type": "ping"}` | heartbeat, answered with `{"type": "pong"}` |
| client → server | `{"type": "stop"}` | flush the transcript, reply `stopped`, close with 1000 |
| server → client | `{"type": "status", "status": "connected", "mode": "mock"}` | first message on every connection, sent once the socket has joined the meeting's session; `mode` is `deepgram` or `mock` |
| server → client | `{"type": "transcript", ...}` | one segment: `id`, `meeting_id`, `sequence`, `speaker`, `text`, `timestamp`, `confidence`, `is_final`, and `emitted_at` (server clock, for latency measurement) |
| server → client | `{"type": "status", "status": "stream_complete"}` | the transcription source has finished (the demo script ran out, or a stopped stream was flushed) |
| server → client | `{"type": "status", "status": "stopped"}` | reply to `stop`, sent after the flush |
| server → client | `{"type": "error", "code": "...", "message": "...", "retryable": true}` | a typed error, always followed by a close frame |

**Sequence numbers.** Final segments are numbered 1, 2, 3, … per meeting. Before a session starts a source it reads the last stored number, so numbering continues across reconnects (and the demo script picks up where it stopped instead of starting over); if the previous session's last final was sent but failed to store, the next one numbers on from it instead, so no number is given to two lines. An interim result carries the number its final version will get. The client orders segments by sequence, drops finals it already has and discards interim results that a newer segment has superseded; the load test checks every socket for gaps and duplicates by the same rule.

**What a client can fetch.** The session stores each final before it sends the next transcript message, and it sends a socket `connected` only once the socket has joined the session and a final sent just before the join, if any, is stored. So a client that has received `connected` or transcript message N can fetch every final it lacks below that point from `GET /api/meetings/{id}/transcript`, apart from finals whose write failed. Each read is answered by one store: during a PostgreSQL outage, finals written to the in-memory fallback aren't in PostgreSQL's transcript and the other way round, and the read never mixes the two. A meeting the serving store doesn't know is a 404, which the client retries.

**Typed errors.**

| `code` | Close code | Retryable | Sent when |
| --- | --- | --- | --- |
| `meeting_not_found` | 1008 | no | the meeting id is unknown |
| `meeting_ended` | 1008 | no | the meeting has already ended |
| `origin_not_allowed` | 1008 | no | the browser's `Origin` is not in `ALLOWED_ORIGINS` |
| `too_many_connections` | 1013 | yes | the client IP already has `WS_MAX_CONNECTIONS_PER_IP` streams open |
| `session_time_limit` | 1008 | no | the connection reached `SESSION_MAX_SECONDS` |
| `slow_consumer` | 1013 | yes | the client read too slowly: its socket's queue reached `WS_MAX_QUEUED_MESSAGES` with no superseded interim results left to drop |
| `transcription_unavailable` | 1011 | yes | Deepgram can't be reached or dropped the stream |
| `internal_error` | 1011 | yes | anything unexpected on the server |

**Reconnect policy** ([`frontend/src/services/websocket.ts`](frontend/src/services/websocket.ts)):

- Reconnect only after an abnormal close or an error with `"retryable": true`. A 1000 close or a non-retryable error ends the session.
- At most 5 attempts. Each one waits a random time between half and all of 1, 2, 4, 8 and 16 s, so clients dropped at the same moment (by a server restart, say) spread their retries instead of reconnecting in lockstep; the five attempts take 15.5 to 31 s in all. After that the room shows *Disconnected* with a Reconnect button.
- A connection that stays open for 10 s, or delivers a transcript, restores the full retry budget.
- A ping goes out every 15 s. If nothing at all arrives between two pings, the link is treated as dead and reopened.
- `stop` waits up to 5 s for `stopped` and never reconnects.
- Every session gets a fresh MediaRecorder, because only a recording's first chunk carries the container header.

**Gap fill** (same file): the live view loads the finals the socket didn't deliver from `GET /api/meetings/{id}/transcript?after_sequence=N`, where N is the end of its *settled* transcript (every final up to N is either on screen or not stored at all).

- It fetches on every `connected`, so a viewer that reconnects gets what was said while it was away even if the room has gone quiet, and one that joins late gets the lines spoken before it arrived.
- It fetches when a final skips numbers, or when an interim result runs ahead of the transcript (interim N means finals up to N − 1 exist). That catches what the fetch on `connected` can't see: a final relayed from another instance, or one that was still being stored when the 2 s wait before `connected` ran out.
- It fetches once more when the session ends (`stream_complete`, `stopped`, or a failure such as `meeting_ended` on a reconnect), because the meeting may have ended while the viewer was away.
- Stored finals are merged by sequence and de-duplicated by sequence and id, so a line that arrives both ways appears once. Live finals and interim results that arrive during a fetch are shown as usual, and a gap that opens meanwhile is checked when the fetch returns.
- A response settles the transcript up to the highest number the client knew of when it asked: a final still missing below that was never stored (the server logs failed writes), so it isn't fetched again. A response that isn't a list of finals settles nothing and counts as a failed fetch.
- A failed fetch is retried after about 1, 2 and 4 s (jittered). If all of them fail, the room shows a quiet note that some earlier lines couldn't be loaded and the meeting page has the full transcript, and the next connection tries again.
- Screen readers hear each live line as it arrives and a loaded batch once, as "N earlier lines loaded", not line by line. The *Jump to latest* count leaves out lines loaded above the last one the reader saw.

## Design decisions and trade-offs

- **Lazy Deepgram connection with KeepAlive.** A Deepgram stream opens when the recorder's first audio frame arrives, because that frame carries the WebM/Ogg header Deepgram uses to detect the encoding (no codec settings are hard-coded); viewers never open one. While the microphone is paused, the backend sends a KeepAlive every 5 s, since Deepgram closes a stream that receives neither audio nor KeepAlive for about 10 s. *Trade-off:* the Deepgram handshake adds to the latency of the first words.
- **Flush before close.** Stopping a recording, or losing its socket, flushes the source before anything is torn down: the server sends Deepgram `CloseStream`, waits up to 3 s for the remaining final results to be published and stored, and only then answers `stopped` and closes with 1000. Before sending `stop`, the browser waits up to 1 s for MediaRecorder's last chunk. *Trade-off:* ending a meeting takes a moment longer; in exchange the last sentence isn't dropped.
- **One transcription source per meeting.** Only the socket that owns the source is transcribed; audio from a second tab is ignored and logged. When the owner of a demo script leaves, a remaining viewer inherits it; a Deepgram stream ends with its owner, because its audio comes from that browser. *Trade-off:* no mixing of several microphones into one meeting, in exchange for a single ordered transcript per meeting.
- **Bounded per-socket queues; slow consumers are cut off.** Fan-out never waits for a socket: each one has a queue of at most `WS_MAX_QUEUED_MESSAGES` messages (default 256), drained by its own sender task, and a queue only backs up while its socket can't take more data (uvicorn stops sending to a socket once more than 64 KiB is waiting to be written to it). When a message arrives at a full queue, interim results that a later transcript message supersedes are dropped first, since the client would replace them anyway. If the queue is still full, the socket is evicted: its backlog is discarded, it gets a retryable `slow_consumer` error and a 1013 (*Try Again Later*) close, the code `too_many_connections` already uses for a temporary refusal, and the server lets go of the connection even if the client never reads again. Final segments are never silently dropped or reordered: a socket gets every final in sequence order until it is told it fell behind, the client's reconnect policy brings the viewer back at the live position, and gap fill loads what it missed from the stored transcript. Measured on 2026-11-28 at `ce89865` on an 8 GB Apple M3 laptop: the largest demo-script message is 341 bytes, so a full queue of them is at most 85 KiB of payload (188 KiB as Python strings), the same order as that 64 KiB write buffer; the whole demo script sends 82 messages to a socket, so demo mode never reaches the cap; and the send that overflows a full 256-message queue costs about 20 µs, one pass over the queue. *Trade-off:* a viewer that is cut off loses its discarded backlog, and whatever is published before it reconnects, from the live stream; it gets those lines back from the stored transcript in one batch after it reconnects, not as they were spoken. The cap counts messages, not bytes.
- **Gap fill over REST, not replay on the socket.** A viewer that comes back fetches the finals it missed (`GET /transcript?after_sequence=N`) rather than having the server replay them on its new socket. A replay of a long outage would go through the same queue capped at `WS_MAX_QUEUED_MESSAGES`, so it would trip `slow_consumer` on exactly the viewers that are catching up, and it would need protocol messages to mark where the replay ends. The stored transcript is already the record of the meeting, a fetch from it works the same for a viewer on another instance, and the filter is a range on the unique (`meeting_id`, `sequence`) index. Correctness rests on ordering, which [`backend/tests/test_gap_fill.py`](backend/tests/test_gap_fill.py) pins: each final is stored before the next transcript message goes out, a socket is sent `connected` only after it has joined and the final in flight is stored, and a transcript read comes from one store. *Trade-off:* one extra request per connection, `connected` can wait up to 2 s for a slow write, missed lines appear as a batch after the reconnect, and a final whose write to the store failed stays missing, as it does on the details page.
- **Recoverable storage fallback.** PostgreSQL is the primary store. When it can't be reached, a circuit breaker opens and retries with exponential backoff (2 s, doubling up to 60 s); meanwhile requests are served from memory (`ALLOW_MEMORY_FALLBACK=true`, the default) or fail fast with 503 (`false`, as Docker Compose sets it). Errors that aren't connectivity problems, such as bad data or SQL bugs, are raised rather than hidden by the fallback, and `/health` reports which store is serving. *Trade-off:* writes made during an outage stay in memory and aren't copied back.
- **Single-instance assumption.** Source ownership, the per-IP socket count and the rate-limit counters live in process memory, so the backend is meant to run as one instance (the hosted deployment was a single service). Redis relays each meeting's messages between instances, so a viewer connected to another instance still sees the live transcript, but a meeting's audio has to reach one instance. *Trade-off:* simple and fast on one machine; scaling out needs routing by meeting id or an ownership lease in Redis.
- **Proxy-aware rate limits.** uvicorn takes the client IP from `X-Forwarded-For` (`proxy_headers` with `FORWARDED_ALLOW_IPS`, default `*`), so limits apply per visitor behind Railway's edge or nginx: 20 new meetings per minute per IP (`CREATE_MEETING_RATE_LIMIT`), 5 insight requests per minute, and 3 concurrent streams (`WS_MAX_CONNECTIONS_PER_IP`). A 429 response carries `Retry-After`. WebSocket handshakes are also checked against `ALLOWED_ORIGINS`, so other sites can't open streams from a visitor's browser. *Trade-off:* `*` trusts any peer's header, so uvicorn must only be reachable through the proxy; otherwise restrict it to the proxy's address.
- **Insights at meeting end, validated and cached.** Ending a meeting starts generation in the background, so the end request isn't held up by the model and the insights are usually ready by the time the details page opens; a failure is logged and the Generate button still works. Groq runs in JSON mode, the reply is validated against a Pydantic model, and an unusable reply gets one corrective retry before the API returns 502. A per-meeting lock makes the automatic run and concurrent requests share one model call, and saved insights are returned until `?force=true`. Transcripts longer than `AI_MAX_TRANSCRIPT_CHARS` are cut in the middle: whole lines from the start (a third of the budget) and from the end are kept, and the gap is marked for the model.
- **Idempotent, key-protected export to GitHub Issues.** Each issue body ends with a hidden marker naming the meeting and a hash of the action item (case and spacing ignored). Before filing, the server lists the repository's labelled issues, open and closed, and reuses any whose marker matches, and exports for one meeting run one at a time, so a double click, a retry after a timeout or a request that failed halfway never files an item twice. Because the API has no accounts, exporting needs `X-Export-Key` as well as the server's token, and GitHub's error bodies are logged, never passed to clients. *Trade-off:* only the 1,000 most recent labelled issues are checked, and regenerated insights with reworded items produce new issues.

## Performance

Measured with the asyncio WebSocket load generator in [`loadtest/`](loadtest/) against the live-stream endpoint. Full tables, commands and caveats are in [`loadtest/RESULTS.md`](loadtest/RESULTS.md). These runs predate the bounded per-socket queues (`WS_MAX_QUEUED_MESSAGES`); the load test has not been re-run since that change.

- **Date:** 2026-10-10 (US Eastern; the runs took place 00:47–00:51 UTC on 2026-10-11)
- **Commit:** `a6df65f` (fix(evals): send reasoning_effort the way production does), on the load-test branch, which was later merged into master (`45d82d3`). The load path is master at the time (`78bfede`) plus `feat(ws): add a server emit timestamp to transcript messages` and `feat(api): make the create-meeting rate limit configurable`.
- **Machine:** MacBook Air, Apple M3 (8 cores), 8 GB RAM, macOS 26.5.2, shared with other workloads and swapping during the runs; each run was gated on, and judged by, a machine-idle rule fixed in advance, and all three passed on the first attempt
- **Setup:** backend run natively (Python 3.11.15); PostgreSQL 16 and Redis 7 in Docker; load generator on the same machine
- **Mode:** `MOCK_TRANSCRIPTION=true`, so a scripted transcript and no Deepgram or Groq calls

**Ramp to 200 concurrent meetings.** One streaming socket per meeting, each sending a 1,000-byte frame every 250 ms, in stages of 10, 50, 100 and 200 meetings held for 20 s each. All 200 sockets opened and closed cleanly (1000), no error frames, and 2,071 final segments arrived with 0 sequence gaps and 0 duplicates.

| Concurrent meetings | Sockets opened in the stage | Time to `connected`, p50 / p95 | Ping RTT, p50 / p95 | Transcript delivery, p50 / p95 / p99 |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 10 | 68.0 / 71.4 ms | 0.8 / 3.0 ms | 0.8 / 1.9 / 5.0 ms |
| 50 | 40 | 134.0 / 154.4 ms | 2.4 / 4.9 ms | 0.5 / 2.7 / 8.7 ms |
| 100 | 50 | 136.7 / 185.8 ms | 1.8 / 11.5 ms | 0.4 / 2.4 / 26.6 ms |
| 200 | 100 | 163.9 / 221.0 ms | 3.3 / 8.9 ms | 0.4 / 2.2 / 16.6 ms |

Backend CPU averaged 10.8 % of one core (max 74.5 %); RSS averaged 46.3 MB (max 109.7 MB). Transcript delivery p95 stays between 1.9 and 2.7 ms at every stage. Time to `connected` grows with the size of each burst, because all of a stage's new sockets open in the same event-loop tick, and tails widen from 100 meetings up (delivery p99 26.6 ms at 100). Before sending `connected`, each socket looks its meeting up in PostgreSQL through SQLAlchemy's default pool (5 connections plus 10 overflow), which is a candidate for the setup-time growth but has not been profiled.

**Fan-out: one streamer plus M viewers per meeting**, held for 30 s.

| Run | Sockets | Final segments | Time to `connected`, p50 / p95 | Ping RTT, p50 / p95 | Transcript delivery, p50 / p95 / p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 15 meetings × 8 viewers | 135 | 1,254 | 2.1 / 9.0 ms | 0.8 / 3.2 ms | 1.2 / 3.2 / 7.5 ms |
| 10 meetings × 20 viewers | 210 | 2,034 | 4.0 / 144.2 ms | 0.9 / 3.8 ms | 2.8 / 5.9 / 17.3 ms |

Both runs: every socket opened and closed with 1000, no errors, 0 sequence gaps or duplicates. Backend CPU averaged 5.5 % and 6.8 % of one core (max 13.2 % and 29.9 %) and RSS peaked at 118.4 MB. Raising viewers per meeting from 8 to 20 moved delivery p95 from 3.2 to 5.9 ms, consistent with each message being queued for more subscribers. In the 10 × 20 run about 10 of the 210 sockets took 144–258 ms to receive `connected` while the median stayed at 4 ms, which looks like a short machine stall during swapping rather than a per-socket cost; it was not isolated.

**What these numbers are, and aren't.** Transcript delivery is the client's receive time minus the server's `emitted_at` stamp, which is a true one-way latency only because client and server share a clock here. Mock mode isolates the transport and fan-out path (WebSocket accept, the per-meeting session, the Redis relay, per-subscriber queues) from speech-to-text latency; Deepgram mode and Groq under concurrent load were not measured. Backend, databases and load generator shared one busy 8 GB laptop, so these figures describe that machine's mock-mode behaviour, not the backend's limit on server hardware. The first run surfaced one fix: the 20-per-minute limit on `POST /api/meetings` stopped a single host from creating 200 meetings, so `feat(api): make the create-meeting rate limit configurable` added `CREATE_MEETING_RATE_LIMIT` (default unchanged).

**Reproduce:**

```bash
# PostgreSQL 16 and Redis 7 on spare ports, plus the database the backend will use
docker run -d --rm --name mse-postgres -e POSTGRES_PASSWORD=postgres -p 5434:5432 postgres:16
docker run -d --rm --name mse-redis -p 6381:6379 redis:7
until docker exec mse-postgres pg_isready -h 127.0.0.1 -U postgres >/dev/null; do sleep 1; done
docker exec mse-postgres createdb -U postgres meetsense_test

# Backend in mock mode, with the two per-IP limits raised for a single-host test
cd backend
python3.11 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
MOCK_TRANSCRIPTION=true \
DATABASE_URL=postgresql://postgres:postgres@localhost:5434/meetsense_test \
REDIS_URL=redis://localhost:6381 \
ALLOW_MEMORY_FALLBACK=false \
WS_MAX_CONNECTIONS_PER_IP=500 \
CREATE_MEETING_RATE_LIMIT=1000/minute \
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000 --log-level warning &
SERVER_PID=$!

# The three runs above; each prints a summary and writes a JSON report to loadtest/results/
cd ../loadtest
../backend/.venv/bin/python -m wsload.run ramp \
  --stages 10,50,100,200 --stage-hold 20 --server-pid $SERVER_PID
../backend/.venv/bin/python -m wsload.run fanout \
  --meetings 15 --viewers 8 --fanout-hold 30 --server-pid $SERVER_PID
../backend/.venv/bin/python -m wsload.run fanout \
  --meetings 10 --viewers 20 --fanout-hold 30 --server-pid $SERVER_PID
```

## Evaluation

Two offline harnesses live in [`backend/evals/`](backend/evals/); the app never imports them. They need Groq and Deepgram keys, so CI never runs them; their scoring and orchestration code is covered by unit tests with fake clients.

**Insights eval.** Scores what `/summarize` produces against 20 synthetic meetings (fictional companies and people, covering standups, planning, incident reviews, sales calls and 1:1s), each with hand-written ground truth. It uses the app's transcript formatting, `GROQ_MODEL` and one-retry policy.

| Metric | How it is scored |
| --- | --- |
| Action items: precision, recall, F1 | a predicted item matches an expected `{owner, task}` when the owner's name appears in it and its `difflib` similarity to the task is at least 0.6; greedy one-to-one matching |
| Decisions and open questions: recall | the same fuzzy text match, without the owner check |
| Summary coverage | a key point counts as covered when at least 60 % of its significant words appear in the summary |
| Latency | wall-clock time of the Groq call or calls for each meeting |
| Tokens per meeting-hour | prompt plus completion tokens over the fixtures' nominal durations; a dollar estimate only if you pass prices |

```bash
cd backend
GROQ_API_KEY=... .venv/bin/python -m evals.run_eval    # JSON report in evals/results/
```

First results, two runs on 2026-11-01 at `4ab018e` (Groq `openai/gpt-oss-120b` with the production settings, free tier; [`backend/evals/RESULTS.md`](backend/evals/RESULTS.md)):

| Mean over 20 meetings | Run A | Run B |
| --- | ---: | ---: |
| Action items precision / recall / F1 | 0.345 / 0.392 / 0.332 | 0.377 / 0.332 / 0.296 |
| Decisions recall | 0.275 | 0.275 |
| Open questions recall | 0.50 | 0.45 |
| Summary key-point coverage | 0.237 | 0.188 |
| Latency per meeting, mean | 2.74 s | 3.56 s |
| Estimated cost per meeting-hour | $0.0012 | $0.0011 |

These scores are a lower bound, not the quality a reader sees: matching is lexical, so correct paraphrases count as misses. For example, the model's "Jae-won will add Retry-After details to the documentation today" does not match the expected "Document the Retry-After header for the frontend team". The 1 and 2 meetings with no usable reply were free-tier rate limits (429), which score recall 0. Next: a paraphrase-tolerant matcher, checked against hand labels, so the metric measures the model rather than the wording.

**Word error rate.** `evals.wer` computes word-level WER (substitutions, deletions and insertions over reference words) after a documented normalization. `evals.transcribe_audio` produces the hypothesis by streaming an audio file through the same `DeepgramStreamer` the backend uses. No audio ships with the repository; bring a recording you have the rights to and a reference transcript.

```bash
DEEPGRAM_API_KEY=... .venv/bin/python -m evals.transcribe_audio meeting.webm > hypothesis.txt
.venv/bin/python -m evals.wer reference.txt hypothesis.txt
```

Without its key, `run_eval` or `transcribe_audio` prints a message and exits 0. Matching rules and the fixture format: [`backend/evals/README.md`](backend/evals/README.md).

## Tech stack

| Area | Technology |
| --- | --- |
| Frontend | React 19, TypeScript, Vite, React Router 7, Axios; Atkinson Hyperlegible Next for speech and Archivo for the interface, self-hosted through Fontsource; Vitest and Testing Library |
| Backend | Python 3.11, FastAPI, uvicorn, Pydantic v2 |
| Live transcription | Deepgram nova-2 streaming API over WebSockets, with interim results and diarization; a scripted mock source for demo mode |
| AI insights | Groq chat completions in JSON mode; default model `openai/gpt-oss-120b` with low reasoning effort (the project moved off `llama-3.3-70b-versatile` after Groq retired it for free and developer tiers on 2026-08-16) |
| Storage | PostgreSQL with SQLAlchemy 2.0 async, asyncpg and Alembic; in-memory fallback |
| Messaging | Redis pub/sub (redis-py asyncio), optional |
| Integrations | GitHub REST API through httpx, for the action-item export |
| Rate limiting | slowapi |
| Quality | pytest, ruff, ESLint, TypeScript compiler; GitHub Actions |
| Delivery | Docker and Docker Compose (nginx serves the frontend); Railway config for the backend, Vercel config for the frontend |

## Running locally

Prerequisites: Python 3.11, Node.js 20.19 or newer (`frontend/.nvmrc` pins 24), and optionally Docker.

### Demo mode

Every backend setting has a working default, so a clean clone runs with an empty `backend/.env`:

| Without | MeetSense uses |
| --- | --- |
| `DEEPGRAM_API_KEY` | the scripted mock transcript; the live room shows a *Demo mode — simulated transcript* badge and doesn't transcribe the microphone |
| `GROQ_API_KEY` | no insights; *Generate AI Insights* reports that insights aren't configured (HTTP 503) |
| `DATABASE_URL` | in-memory storage, cleared on restart |
| `REDIS_URL` (blank) | in-process fan-out only |

### Backend

```bash
git clone https://github.com/shreyashyadav1/MeetSense.git
cd MeetSense/backend
python3.11 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env               # leave every value empty for demo mode, or add keys
python main.py                     # http://localhost:8000, API docs at /docs
```

`python main.py` is the production entry point (Docker and Railway use it) and doesn't reload on code changes; while developing, run `uvicorn app.main:app --reload` instead. With `DATABASE_URL` set, the backend applies pending Alembic migrations at startup, and `postgres://` URLs with `?sslmode=require`, as hosting providers issue them, work unchanged.

### Frontend

In a second terminal:

```bash
cd MeetSense/frontend
npm ci
npm run dev                        # http://localhost:5173
```

By default the app calls the backend at `http://localhost:8000`. To use another backend, copy `.env.example` to `.env.local` and set `VITE_API_URL`. Setting it to an empty value switches to same-origin URLs, which the Vite dev server proxies (`/api`, `/ws` and `/health`) to `localhost:8000`.

### Docker Compose

From the repository root:

```bash
docker compose up --build
```

| Service | What runs | Reachable at |
| --- | --- | --- |
| `frontend` | nginx serving the production build and proxying `/api` and `/ws` to the backend | http://localhost |
| `backend` | the FastAPI image from `backend/Dockerfile`, running as a non-root user | http://localhost:8000 |
| `postgres` | PostgreSQL 16, data in the `postgres-data` volume | the Compose network only |
| `redis` | Redis 7 | the Compose network only |

`backend/.env` is optional here too (the Compose file marks it `required: false`, which needs Docker Compose v2.24 or newer), so the stack starts in demo mode with nothing but Docker. Compose points the backend at its own PostgreSQL and Redis and sets `ALLOW_MEMORY_FALLBACK=false`, so a database problem fails loudly instead of meetings quietly living in memory. Stop the stack with `docker compose down`; add `-v` to delete the database volume.

### Real transcription and insights

Add keys to `backend/.env` and restart the backend:

```env
DEEPGRAM_API_KEY=...   # console.deepgram.com
GROQ_API_KEY=...       # console.groq.com
```

With a Deepgram key the backend switches to live transcription automatically (`MOCK_TRANSCRIPTION` forces either mode). Browsers only grant microphone access on `localhost` or over HTTPS.

## Configuration

The backend reads environment variables and `backend/.env` ([`backend/app/core/config.py`](backend/app/core/config.py)). Every setting is optional.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DEEPGRAM_API_KEY` | empty | Deepgram key for live transcription |
| `MOCK_TRANSCRIPTION` | empty | `true` or `false` forces a mode; empty means mock exactly when `DEEPGRAM_API_KEY` is empty |
| `SESSION_MAX_SECONDS` | `1800` | longest time one stream connection may stay open |
| `WS_MAX_CONNECTIONS_PER_IP` | `3` | concurrent stream sockets per client IP |
| `WS_MAX_QUEUED_MESSAGES` | `256` | messages queued for one stream socket, at least 16; when the queue is full, superseded interim results are dropped, then the socket is closed with `slow_consumer` |
| `GROQ_API_KEY` | empty | Groq key; empty disables insights (`/summarize` returns 503) |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | model used for insights; Groq retires models over time, so this is a setting rather than code |
| `GROQ_REASONING_EFFORT` | `low` | `low`, `medium` or `high` for reasoning models such as gpt-oss; blank for models without reasoning |
| `GROQ_TEMPERATURE` | `0.3` | sampling temperature, 0 to 2 |
| `GROQ_MAX_TOKENS` | `4096` | completion token limit, including the reasoning tokens gpt-oss spends before answering |
| `GROQ_TIMEOUT_SECONDS` | `30` | timeout for each Groq request |
| `AI_MAX_TRANSCRIPT_CHARS` | `32000` | transcript budget for the prompt (at least 1000); longer transcripts are cut in the middle |
| `AUTO_INSIGHTS_ON_END` | `true` | generate insights in the background when a meeting ends (only with `GROQ_API_KEY`); `false` leaves it to the Generate button |
| `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_EXPORT_KEY` | empty | the action-item export: a fine-grained token with Issues read and write on one repository, that repository as `owner/name`, and the secret callers send in `X-Export-Key`. Export returns 503 until all three are set |
| `GITHUB_ISSUE_LABEL` | `meetsense` | label put on exported issues and used to find earlier exports; create it in the repository first |
| `GITHUB_API_URL`, `GITHUB_TIMEOUT_SECONDS` | `https://api.github.com`, `15` | API base (GitHub Enterprise Server) and per-request timeout |
| `DATABASE_URL` | empty | PostgreSQL URL; `postgres://`, `postgresql://` and `?sslmode=` are accepted. Empty: in-memory storage |
| `DB_DISABLE_STATEMENT_CACHE` | `false` | `true` behind transaction-mode poolers (PgBouncer, the Supabase pooler on port 6543) |
| `ALLOW_MEMORY_FALLBACK` | `true` | while PostgreSQL is unreachable: serve from memory (`true`) or return 503 (`false`) |
| `REDIS_URL` | `redis://localhost:6379` | Redis for the cross-instance relay; blank disables it (`.env.example` leaves it blank) |
| `ALLOWED_ORIGINS` | `http://localhost` and `http://127.0.0.1`, each also on ports 5173, 4173 and 3000, plus `https://meet-sense.vercel.app` | comma-separated origins for CORS and the WebSocket `Origin` check; `*` allows any. Keep `http://localhost` (Docker) and `http://localhost:5173` (Vite) when overriding it for local use |
| `CREATE_MEETING_RATE_LIMIT` | `20/minute` | slowapi limit for `POST /api/meetings`, per client IP |
| `FORWARDED_ALLOW_IPS` | `*` | proxies whose `X-Forwarded-For` is trusted (used by `python main.py`) |
| `PORT` | `8000` | port for `python main.py` |

Frontend, at build time: `VITE_API_URL`. Unset means `http://localhost:8000`; `https://host` puts REST on `https://host` and the stream on `wss://host`; an empty value means same-origin URLs, for the nginx image and the Vite dev proxy.

Tests: `TEST_DATABASE_URL` (default `postgresql://postgres:postgres@localhost:5433/meetsense_test`) and `TEST_REDIS_URL` (default `redis://localhost:6380/0`).

## API

Interactive OpenAPI docs are served at `/docs`. Errors are JSON with a readable `detail` string; validation errors (422) also carry the structured `errors` list.

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/meetings` | Create a meeting from `{"title": "..."}` (1–120 characters after trimming); 201. Rate-limited per IP |
| `GET` | `/api/meetings?limit=50&offset=0` | List meetings, newest first; `limit` 1–100 |
| `GET` | `/api/meetings/{id}` | One meeting |
| `POST` | `/api/meetings/{id}/end` | End an active meeting; 409 if it has already ended |
| `GET` | `/api/meetings/{id}/transcript?after_sequence=0` | Stored final segments, in sequence order; `after_sequence=N` returns only those numbered above N (the live view's gap fill) |
| `POST` | `/api/meetings/{id}/summarize` | Generate insights, or return the saved ones; `?force=true` regenerates. 400 without a transcript, 502 if the model fails, 503 if not configured; 5 per minute per IP |
| `GET` | `/api/meetings/{id}/insights` | Saved insights; 202 `{"status": "generating"}` while a generation runs, 404 if there are none |
| `POST` | `/api/meetings/{id}/action-items/github-issues` | File the action items chosen as `{"items": [0, 2]}` (indexes, 1–20 of them) as GitHub issues; needs `X-Export-Key`. Returns one issue per item, `"created": false` when an earlier export already filed it. 401, 404 without insights, 502 if GitHub fails (safe to retry), 503 if not configured; 5 per minute per IP |
| `GET` | `/health` | Which backends are in use; 503 only when PostgreSQL is down and the memory fallback is disabled |
| `WS` | `/ws/meetings/{id}/stream` | Live audio in, transcript out; see [Streaming protocol (v2)](#streaming-protocol-v2) |

`/health` in demo mode returns `{"status": "degraded", "database": "memory", "redis": "unavailable", "transcription": "mock", "ai": "not_configured", "github_export": "not_configured"}`; `status` is `ok` only when PostgreSQL and Redis are both in use.

## Testing and CI

| Suite | Tests | Run |
| --- | --- | --- |
| Backend, pytest | 239: 229 unit tests plus 10 integration tests against PostgreSQL and Redis (all pass in CI, 2026-11-30) | `cd backend && pip install -r requirements-dev.txt && pytest` |
| Frontend, Vitest | 143, in 15 files (CI, 2026-11-30) | `cd frontend && npm ci && npm test` |

The backend suite covers the WebSocket protocol (in process and against a live uvicorn server), source ownership, flush and reconnect behavior, bounded queues and slow-consumer eviction, the orderings and `after_sequence` filter that gap fill relies on (store before send, join before `connected`, one store per transcript read, no reused numbers), store failover and recovery, migrations, the cross-instance Redis relay, the Deepgram streamer against a local fake server, insight generation, the GitHub export against a fake GitHub API (duplicates, retries after a failure, other meetings' issues), request and provider-call spans, the usage ledger and its cost arithmetic, and the eval scoring. It never calls Deepgram, Groq or GitHub. The frontend suite covers the protocol parser, the socket client's backoff and its jitter (with chosen and seeded random sources), retry budget, heartbeat, stop handshake and gap fill (with a fake WebSocket and fetches answered by hand, which reject when aborted, as axios does), microphone capture (with fake media devices), transcript ordering and merging, what the live transcript announces to screen readers, choosing action items and filing them as GitHub issues (key handling and each error the export can return), the pages, and routing through the app's real router: each route and the catch-all redirect, link targets and the current nav link, and moving from the meeting list through the live room to the saved meeting.

Integration tests are skipped when the servers in `TEST_DATABASE_URL` and `TEST_REDIS_URL` aren't reachable. To run them locally:

```bash
docker run -d --rm -p 5433:5432 -e POSTGRES_PASSWORD=postgres postgres:16
docker run -d --rm -p 6380:6379 redis:7
cd backend && pytest
```

Static checks: `ruff check . && ruff format --check .` in `backend/`; `npm run lint && npm run typecheck && npm run build` in `frontend/`.

GitHub Actions runs both suites on pull requests and on pushes to `master` that touch the relevant directory. **Backend CI** runs ruff, `alembic upgrade head` followed by `alembic check` (the migrations must match the models), and pytest with PostgreSQL 16 and Redis 7 service containers. **Frontend CI** runs lint, typecheck, tests and the production build on Node 24.

## Project layout

```text
backend/
  app/api/          REST routes, the WebSocket endpoint, /health
  app/services/     session hub, Deepgram streamer, mock source, stores, Groq client, Redis, GitHub export
  app/models/       API schemas and the WebSocket protocol (ws.py)
  app/db/           ORM models, engine, migration runner
  migrations/       Alembic revisions
  evals/            insights eval and WER harness (offline)
  tests/            pytest suite
frontend/src/
  services/         REST client, WebSocket client, protocol parser, microphone, health monitor
  hooks/ pages/ components/
docs/               GitHub export and tracing guides, screenshots
loadtest/           WebSocket load generator and recorded results
docker-compose.yml  postgres, redis, backend, frontend
```

## Limitations and next steps

- **Hosted demo offline.** It will be restored; until then, run it locally.
- **No accounts.** Anyone who can reach the API can list and read every meeting, and there is no delete endpoint; only the GitHub export is behind a key. Next: per-user meetings behind authentication.
- **Export has no UI yet.** Action items are chosen by index through the API; the meeting page doesn't offer an export button.
- **One backend instance.** Source ownership, socket caps, rate-limit counters and the last number sent with a final that failed to store are per process. Next: route each meeting to one instance or hold source ownership in Redis, and move the counters there too.
- **Outage writes stay in memory.** Meetings created during a PostgreSQL outage aren't copied back once it recovers, and neither are lines written during one, so a live viewer that missed them can't fetch them afterwards (the details page lacks them too).
- **Slow viewers are cut off, then caught up in a batch.** A socket whose queue fills with finals is closed with `slow_consumer`; it reconnects at the live position and loads the lines it missed from the stored transcript, so they appear together after the reconnect rather than live (the same goes for a socket that drops for any other reason). A final whose write to the store failed can't be recovered this way. The cap counts messages rather than bytes, and a client whose socket accepts no data at all never receives the error frame; it sees the connection drop and reconnects anyway.
- **Transcription scope.** English only (`en-US`), the nova-2 model is fixed, and diarized speakers are labeled *Speaker N*. Demo mode doesn't transcribe the microphone.
- **Insights.** The background run at meeting end lives in the API process: a restart while it runs loses it (the user generates the insights by hand), and with several API instances only the one that ended the meeting reports 202 while it runs. Very long transcripts lose their middle to the prompt budget.
- **Measurement gaps.** The load test ran in mock mode on one laptop, and Deepgram mode and concurrent insight generation are unmeasured. The insights eval's lexical matcher undercounts paraphrased answers, and word error rate has not been measured, because no licensed recording with a reference transcript ships with the repository. The usage ledger and cost-per-meeting-hour endpoint are tested against stubbed providers only; no real Deepgram stream has been metered yet.

## License

MIT; see [LICENSE](LICENSE).
