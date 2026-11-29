"""OpenTelemetry tracing and provider cost estimates.

Every HTTP request gets a server span (``TracingMiddleware``) that continues
the caller's W3C traceparent and names its trace in an ``X-Trace-Id`` response
header. Groq completions and Deepgram streams get spans of their own (see
``ai_service`` and ``transcription_hub``).

Exporting is opt-in (``TRACING_ENABLED``): without it spans are still created,
so trace ids exist for correlation, but nothing leaves the process.
"""

from __future__ import annotations

import logging

from opentelemetry import trace
from opentelemetry.propagate import extract
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace import SpanKind, Status, StatusCode
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import settings

logger = logging.getLogger(__name__)

TRACER_NAME = "meetsense"
TRACE_ID_HEADER = "X-Trace-Id"

_provider: TracerProvider | None = None


def configure_tracing(service_version: str) -> TracerProvider | None:
    """Install the process's TracerProvider once; export spans when TRACING_ENABLED.

    Returns None when an SDK provider is already installed (for example by tests).
    """
    global _provider
    if _provider is not None or isinstance(trace.get_tracer_provider(), TracerProvider):
        return None
    resource = Resource.create(
        {"service.name": settings.otel_service_name, "service.version": service_version}
    )
    provider = TracerProvider(resource=resource)
    if settings.tracing_enabled:
        from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter

        endpoint = settings.otel_exporter_otlp_endpoint
        exporter = OTLPSpanExporter(endpoint=endpoint, insecure=True)
        provider.add_span_processor(BatchSpanProcessor(exporter))
        logger.info("Exporting traces to %s", endpoint)
    trace.set_tracer_provider(provider)
    _provider = provider
    return provider


def shutdown_tracing() -> None:
    """Flush and stop the provider installed by ``configure_tracing``."""
    global _provider
    if _provider is not None:
        _provider.shutdown()
        _provider = None


def get_tracer() -> trace.Tracer:
    return trace.get_tracer(TRACER_NAME)


def trace_id_hex(span: trace.Span) -> str | None:
    context = span.get_span_context()
    return format(context.trace_id, "032x") if context.is_valid else None


# --- Cost estimates -----------------------------------------------------------------


def groq_cost_usd(input_tokens: int, output_tokens: int) -> float | None:
    """Estimated cost of one completion, or None when the Groq prices are not configured."""
    input_price = settings.groq_input_usd_per_mtok
    output_price = settings.groq_output_usd_per_mtok
    if input_price is None or output_price is None:
        return None
    return (input_tokens * input_price + output_tokens * output_price) / 1e6


def deepgram_cost_usd(audio_seconds: float) -> float | None:
    """Estimated cost of streaming ``audio_seconds``, or None when no price is configured."""
    price = settings.deepgram_usd_per_audio_hour
    if price is None:
        return None
    return audio_seconds / 3600 * price


# --- Requests -----------------------------------------------------------------------


def _route_template(scope: Scope) -> str | None:
    """The matched route as a template (/api/meetings/{meeting_id}), or None if none matched.

    Built from the path and its parameters, because the route of an included
    router carries only its path inside that router.
    """
    if scope.get("route") is None:
        return None
    segments = scope.get("path", "").split("/")
    for name, value in (scope.get("path_params") or {}).items():
        for index in range(len(segments) - 1, -1, -1):
            if segments[index] == str(value):
                segments[index] = f"{{{name}}}"
                break
    return "/".join(segments)


class TracingMiddleware:
    """A server span per HTTP request, continuing the caller's traceparent.

    Installed outermost, so the recorded status is the one the client gets.
    The span is renamed to the route template once routing has run, so
    meeting ids stay out of span names. WebSocket connections are not traced
    here; their transcription streams have spans of their own.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        carrier = {
            key.decode("latin-1"): value.decode("latin-1")
            for key, value in scope.get("headers", [])
        }
        method = scope.get("method", "GET")
        attributes = {"http.request.method": method, "url.path": scope.get("path", "")}
        status_code = 500

        with get_tracer().start_as_current_span(
            method, context=extract(carrier), kind=SpanKind.SERVER, attributes=attributes
        ) as span:
            trace_id = trace_id_hex(span)

            async def send_with_trace_id(message: Message) -> None:
                nonlocal status_code
                if message["type"] == "http.response.start":
                    status_code = message["status"]
                    if trace_id:
                        MutableHeaders(scope=message)[TRACE_ID_HEADER] = trace_id
                await send(message)

            try:
                await self.app(scope, receive, send_with_trace_id)
            finally:
                route = _route_template(scope)
                if route:
                    span.set_attribute("http.route", route)
                    span.update_name(f"{method} {route}")
                span.set_attribute("http.response.status_code", status_code)
                if status_code >= 500:
                    span.set_status(Status(StatusCode.ERROR))
