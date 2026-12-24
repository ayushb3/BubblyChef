# Gemini AI Provider
"""
Google Gemini provider using the free tier API.
"""

import asyncio
import base64
import json
import logging
import re
from collections.abc import AsyncIterator, Callable
from typing import Any, TypeVar

import httpx
from pydantic import BaseModel, ValidationError

from .provider import (
    AIProvider,
    ProviderFailureKind,
    ProviderUnavailableError,
    StructuredOutputError,
    ToolCall,
    ToolCallResponse,
)

logger = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)

# A real Gemini 429 carries `"status": "RESOURCE_EXHAUSTED"` and the message
# "You exceeded your current quota, please check your plan and billing
# details" for *both* a brief per-minute throttle and an actual daily/spend
# cap — those words alone can't tell the two apart, and a per-minute throttle
# is the common free-tier case. The one field that does distinguish them is
# the QuotaFailure detail's `quotaId`, e.g.
# `GenerateRequestsPerMinutePerProjectPerModel-FreeTier` vs
# `GenerateRequestsPerDayPerProjectPerModel-FreeTier`. Match it directly
# instead of keying off words that appear in both cases.
_QUOTA_ID_RE = re.compile(r'"quotaId"\s*:\s*"([^"]+)"', re.IGNORECASE)

# A project-level *spending cap* 429 ("Your project has exceeded its monthly
# spending cap") is RESOURCE_EXHAUSTED with no QuotaFailure/quotaId detail at
# all, so the quotaId check can't see it and it fell through to
# "rate_limited" — "try again in a minute" for an outage that lasts until the
# cap is raised or resets (#576).
_SPEND_CAP_RE = re.compile(r"spend(?:ing)?\s+cap", re.IGNORECASE)

# A missing or revoked Gemini API key surfaces as HTTP 400 INVALID_ARGUMENT
# (reason `API_KEY_INVALID`, message "API key not valid") — not 401/403 like
# most auth failures. A bare 400-means-bad_request mapping puts the most
# common auth failure in the generic bucket instead of the distinct "auth"
# one users need to hear about (#514).
_API_KEY_INVALID_RE = re.compile(r"API_KEY_INVALID|API key not valid", re.IGNORECASE)

# A video call (#528) for a private, removed or nonexistent video comes back as
# HTTP 403 PERMISSION_DENIED ("The caller does not have permission"), the same
# status a genuinely bad key or project returns. Only the body tells them apart,
# and the account side must stay `auth` so AIManager can fail over to the
# fallback key (#737). A 403 counts as "this video is not reachable" only when
# it carries no sign of a key/project/billing/service problem AND either names
# the video/file or is Gemini's generic "caller does not have permission".
_ACCOUNT_DENIED_RE = re.compile(
    r"api[ _-]?key|consumer|project|has not been used|service[_ ]disabled|disabled|"
    r"suspended|leaked|unregistered caller|billing|quota|credential|referer|ip address",
    re.IGNORECASE,
)
_VIDEO_DENIED_RE = re.compile(
    r"video|file|youtube|caller does not have permission", re.IGNORECASE
)


def _is_video_access_denied(status_code: int, body: str) -> bool:
    """True for a 403 that means the video itself can't be read, not the key."""
    if status_code != 403:
        return False
    if _ACCOUNT_DENIED_RE.search(body):
        return False
    return _VIDEO_DENIED_RE.search(body) is not None


def _classify_http_error(status_code: int, body: str) -> ProviderFailureKind:
    """Classify a Gemini HTTP error response into a `ProviderFailureKind`.

    Args:
        status_code: The HTTP status code Gemini returned. Callers must pass
            the *full*, untruncated response body — the `quotaId` detail this
            relies on can sit past any prefix used for logging/display.
        body: The raw response body (used to tell a quota/billing 429 apart
            from a plain per-minute rate-limit 429).
    """
    if status_code == 429:
        if _SPEND_CAP_RE.search(body):
            return "quota_exhausted"
        quota_match = _QUOTA_ID_RE.search(body)
        if quota_match:
            quota_id = quota_match.group(1).lower()
            if "day" in quota_id:
                return "quota_exhausted"
            if "minute" in quota_id or "second" in quota_id:
                return "rate_limited"
        # No quotaId detail to key off. Gemini's per-minute throttle and its
        # daily/spend-cap 429 share the same RESOURCE_EXHAUSTED status and
        # the same "exceeded your current quota ... billing details"
        # message, so "quota"/"billing"/"resource_exhausted" in the body
        # can't distinguish them — treating any of those words as decisive
        # is exactly what made every real 429 classify as quota_exhausted
        # before this fix. Default to the more common, more benign case
        # (a brief throttle) rather than the alarming one.
        return "rate_limited"
    if status_code in (401, 403):
        return "auth"
    if status_code == 404:
        return "model_not_found"
    if status_code == 400:
        if _API_KEY_INVALID_RE.search(body):
            return "auth"
        return "bad_request"
    if status_code >= 500:
        return "overloaded"
    return "unknown"


# Gemini 5xx responses (overloaded / internal / gateway) are transient; the
# same request usually succeeds a moment later.
_TRANSIENT_STATUS_CODES = frozenset({500, 502, 503, 504})

# The availability pre-check runs before every request. It only has to prove
# the key and model resolve, so it gets a short timeout of its own instead of
# the 60s client default — otherwise a slow check alone could eat most of the
# scan client's 45s budget before the vision call even starts.
_AVAILABILITY_TIMEOUT_SECONDS = 5.0

# A vision retry is only started if at least this much of the caller's budget
# would be left once the backoff has elapsed. Real receipt scans take ~5-8s
# (issue #479), so an attempt with less than this can't realistically finish
# before the scan client aborts; it would only spend quota on a response
# nobody receives.
_MIN_VISION_ATTEMPT_SECONDS = 5.0


# batchEmbedContents takes at most 100 texts per request.
_EMBED_BATCH_SIZE = 100


class GeminiProvider(AIProvider):
    """Google Gemini API provider."""

    BASE_URL = "https://generativelanguage.googleapis.com/v1beta"

    def __init__(
        self,
        api_key: str,
        model: str = "gemini-3.1-flash-lite",
        timeout: float = 60.0,
        vision_timeout: float = 18.0,
        vision_max_retries: int = 1,
        vision_retry_backoff: float = 1.0,
        video_timeout: float = 60.0,
    ):
        """
        Initialize Gemini provider.

        Args:
            api_key: Google AI API key
            model: Model to use (gemini-3.1-flash-lite recommended for free tier —
                fastest and most token-efficient of the current Flash lineup;
                gemini-2.5-flash is deprecated, retiring no earlier than 2026-10-16)
            timeout: Request timeout in seconds for text completions
            vision_timeout: Per-attempt request timeout in seconds for vision
                calls (issue #476). Deliberately shorter than ``timeout`` so a
                single retry still fits inside the Next.js scan client's fixed
                45s abort budget instead of racing it.
            vision_max_retries: Number of retries (beyond the first attempt)
                for vision calls that fail transiently: a network error
                (timeout, connection error) or a Gemini 5xx (overloaded /
                internal error). 4xx responses (auth, malformed request, rate
                limit) are not retried — retrying them can't help.
            vision_retry_backoff: Seconds to wait before a vision retry.
            video_timeout: Request timeout in seconds for a video call (issue
                #528). Gemini watching a video from its URL is far slower than
                a text or image call, so it has its own limit. Video calls are
                not retried.
        """
        self.api_key = api_key
        self.model = model
        self.timeout = timeout
        self.vision_timeout = vision_timeout
        self.vision_max_retries = vision_max_retries
        self.vision_retry_backoff = vision_retry_backoff
        self.video_timeout = video_timeout
        self._client = httpx.AsyncClient(timeout=timeout)
        # #515: the key used to travel as a `?key=...` query param, which
        # httpx (and anything logging request URLs, e.g. Railway/httpx's own
        # INFO logging) writes out in full — plaintext key in every log line
        # for every call. Google's API accepts the same key as a header
        # instead; sending it there keeps it out of the URL entirely.
        self._auth_headers = {"x-goog-api-key": api_key}

    @property
    def name(self) -> str:
        return f"gemini/{self.model}"

    async def complete(
        self,
        prompt: str,
        response_schema: type[T] | None = None,
        temperature: float = 0.7,
        max_output_tokens: int | None = None,
    ) -> T | str:
        """Generate completion using Gemini API."""

        # Build the request
        url = f"{self.BASE_URL}/models/{self.model}:generateContent"

        # If we want structured output, add instructions to the prompt
        full_prompt = prompt
        if response_schema:
            schema_json = json.dumps(response_schema.model_json_schema(), indent=2)
            full_prompt = f"""{prompt}

Respond with valid JSON matching this schema:
```json
{schema_json}
```

Return ONLY the JSON, no markdown formatting or extra text."""

        generation_config: dict[str, Any] = {
            "temperature": temperature,
            "topP": 0.95,
            "topK": 40,
        }

        # If structured output, request JSON mime type
        if response_schema:
            generation_config["responseMimeType"] = "application/json"

        if max_output_tokens is not None:
            generation_config["maxOutputTokens"] = max_output_tokens

        payload: dict[str, Any] = {
            "contents": [{"parts": [{"text": full_prompt}]}],
            "generationConfig": generation_config,
        }

        try:
            response = await self._client.post(
                url,
                json=payload,
                headers=self._auth_headers,
            )
            response.raise_for_status()
        except httpx.HTTPStatusError as e:
            full_body = e.response.text if hasattr(e.response, "text") else str(e)
            error_body = full_body[:500]
            status = e.response.status_code
            # Classify off the full, untruncated body (issue #514): the
            # QuotaFailure `quotaId` detail this relies on can sit past the
            # 500-char prefix used for the display message below.
            kind = _classify_http_error(status, full_body)
            if status == 429:
                raise ProviderUnavailableError(
                    f"Gemini [{self.model}] rate limit 429: {error_body}",
                    kind=kind,
                    status_code=status,
                ) from e
            raise ProviderUnavailableError(
                f"Gemini [{self.model}] API error {status}: {error_body}",
                kind=kind,
                status_code=status,
            ) from e
        except httpx.RequestError as e:
            request_kind: ProviderFailureKind = (
                "timeout" if isinstance(e, httpx.TimeoutException) else "network"
            )
            raise ProviderUnavailableError(
                f"Gemini [{self.model}] connection error: {type(e).__name__}: {e}",
                kind=request_kind,
            ) from e

        # Parse response
        data = response.json()
        try:
            text = data["candidates"][0]["content"]["parts"][0]["text"]
        except (KeyError, IndexError) as e:
            raise StructuredOutputError(f"Unexpected Gemini response format: {data}") from e

        # If no schema, return raw text
        if not response_schema:
            return str(text)

        # Parse structured output
        try:
            # Clean up the response (remove markdown code blocks if present)
            cleaned = text.strip()
            if cleaned.startswith("```json"):
                cleaned = cleaned[7:]
            if cleaned.startswith("```"):
                cleaned = cleaned[3:]
            if cleaned.endswith("```"):
                cleaned = cleaned[:-3]
            cleaned = cleaned.strip()

            parsed = json.loads(cleaned)
            result: T = response_schema.model_validate(parsed)
            return result
        except json.JSONDecodeError as e:
            raise StructuredOutputError(f"Failed to parse JSON: {text}") from e
        except ValidationError as e:
            raise StructuredOutputError(f"Schema validation failed: {e}") from e

    @property
    def supports_vision(self) -> bool:
        return True

    @property
    def supports_video(self) -> bool:
        return True

    @property
    def supports_tool_calling(self) -> bool:
        return True

    @property
    def supports_embeddings(self) -> bool:
        return True

    async def embed(self, texts: list[str], *, model: str, dimensions: int) -> list[list[float]]:
        """Embed texts with `model` (not this provider's own chat model), in batches."""
        vectors: list[list[float]] = []
        for start in range(0, len(texts), _EMBED_BATCH_SIZE):
            batch = texts[start : start + _EMBED_BATCH_SIZE]
            payload = {
                "requests": [
                    {
                        "model": f"models/{model}",
                        "content": {"parts": [{"text": text}]},
                        "outputDimensionality": dimensions,
                    }
                    for text in batch
                ]
            }
            try:
                response = await self._client.post(
                    f"{self.BASE_URL}/models/{model}:batchEmbedContents",
                    json=payload,
                    headers=self._auth_headers,
                )
                response.raise_for_status()
            except httpx.HTTPStatusError as e:
                status = e.response.status_code
                raise ProviderUnavailableError(
                    f"Gemini [{model}] embedding error {status}: {e.response.text[:500]}",
                    kind=_classify_http_error(status, e.response.text),
                    status_code=status,
                ) from e
            except httpx.RequestError as e:
                raise ProviderUnavailableError(
                    f"Gemini [{model}] connection error: {type(e).__name__}: {e}",
                    kind="timeout" if isinstance(e, httpx.TimeoutException) else "network",
                ) from e
            got = [item.get("values") or [] for item in response.json().get("embeddings", [])]
            if len(got) != len(batch) or any(len(v) != dimensions for v in got):
                raise ProviderUnavailableError(
                    f"Gemini [{model}] returned an unexpected embedding shape", kind="unknown"
                )
            vectors += got
        return vectors

    def _build_gemini_tools(self, tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Translate provider-neutral tool schemas to Gemini functionDeclarations format."""
        declarations = []
        for t in tools:
            declarations.append(
                {
                    "name": t["name"],
                    "description": t.get("description", ""),
                    "parameters": t.get(
                        "parameters", {"type": "object", "properties": {}}
                    ),
                }
            )
        return [{"functionDeclarations": declarations}]

    def _messages_to_gemini(self, messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Convert provider-neutral messages to Gemini ``contents`` format.

        Provider-neutral roles:
          - "user"        → Gemini role "user", text part.
          - "assistant"   → Gemini role "model"; content may be a list of
                            pre-built Gemini parts (functionCall parts) or a str.
          - "tool_result" → Gemini role "user", functionResponse part.
                            The node stores pre-built Gemini part dicts in ``content``.
        """
        result = []
        for msg in messages:
            role = msg["role"]
            content = msg["content"]
            if role == "tool_result":
                # Pre-built functionResponse part(s) from the ReAct node
                parts = content if isinstance(content, list) else [content]
                result.append({"role": "user", "parts": parts})
            elif role == "assistant" and isinstance(content, list):
                result.append({"role": "model", "parts": content})
            else:
                result.append({"role": "user" if role == "user" else "model",
                                "parts": [{"text": str(content)}]})
        return result

    async def complete_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.7,
    ) -> ToolCallResponse:
        """Run one tool-calling turn against the Gemini generateContent API.

        Args:
            messages:    Provider-neutral running conversation.
            tools:       Registry tool schemas (name, description, parameters).
            temperature: Sampling temperature.

        Returns:
            ToolCallResponse with either tool_calls or final text.
        """
        url = f"{self.BASE_URL}/models/{self.model}:generateContent"
        gemini_tools = self._build_gemini_tools(tools)
        gemini_contents = self._messages_to_gemini(messages)

        generation_config: dict[str, Any] = {
            "temperature": temperature,
            "topP": 0.95,
            "topK": 40,
        }

        payload: dict[str, Any] = {
            "contents": gemini_contents,
            "tools": gemini_tools,
            "generationConfig": generation_config,
        }

        try:
            response = await self._client.post(
                url,
                json=payload,
                headers=self._auth_headers,
            )
            response.raise_for_status()
        except httpx.HTTPStatusError as e:
            full_body = e.response.text if hasattr(e.response, "text") else str(e)
            error_body = full_body[:500]
            status = e.response.status_code
            # See `complete()` for why classification uses the full body.
            kind = _classify_http_error(status, full_body)
            if status == 429:
                raise ProviderUnavailableError(
                    f"Gemini [{self.model}] tool-calling rate limit 429: {error_body}",
                    kind=kind,
                    status_code=status,
                ) from e
            raise ProviderUnavailableError(
                f"Gemini [{self.model}] tool-calling API error "
                f"{status}: {error_body}",
                kind=kind,
                status_code=status,
            ) from e
        except httpx.RequestError as e:
            request_kind: ProviderFailureKind = (
                "timeout" if isinstance(e, httpx.TimeoutException) else "network"
            )
            raise ProviderUnavailableError(
                f"Gemini [{self.model}] tool-calling connection error: {type(e).__name__}: {e}",
                kind=request_kind,
            ) from e

        data = response.json()
        try:
            parts: list[dict[str, Any]] = (
                data["candidates"][0]["content"]["parts"]
            )
        except (KeyError, IndexError) as e:
            raise ProviderUnavailableError(
                f"Gemini [{self.model}] unexpected tool-calling response: {data}"
            ) from e

        # Collect function calls (if any)
        tool_calls = []
        text_parts = []
        for part in parts:
            if "functionCall" in part:
                fc = part["functionCall"]
                import uuid
                tool_calls.append(
                    ToolCall(
                        id=str(uuid.uuid4()),
                        name=fc["name"],
                        arguments=fc.get("args", {}),
                    )
                )
            elif "text" in part:
                text_parts.append(part["text"])

        if tool_calls:
            return ToolCallResponse(tool_calls=tool_calls)
        return ToolCallResponse(text=" ".join(text_parts).strip() or None)

    async def vision_complete(
        self,
        prompt: str,
        image_bytes: bytes,
        mime_type: str = "image/jpeg",
        response_schema: type[T] | None = None,
        temperature: float = 0.3,
        time_remaining: Callable[[], float] | None = None,
    ) -> T | str:
        """Generate a completion from an image + text prompt using Gemini vision."""
        url = f"{self.BASE_URL}/models/{self.model}:generateContent"

        full_prompt = prompt
        if response_schema:
            schema_json = json.dumps(response_schema.model_json_schema(), indent=2)
            full_prompt = f"""{prompt}

Respond with valid JSON matching this schema:
```json
{schema_json}
```

Return ONLY the JSON, no markdown formatting or extra text."""

        generation_config: dict[str, Any] = {
            "temperature": temperature,
            "topP": 0.95,
            "topK": 40,
        }
        if response_schema:
            generation_config["responseMimeType"] = "application/json"

        image_b64 = base64.b64encode(image_bytes).decode("utf-8")

        payload: dict[str, Any] = {
            "contents": [
                {
                    "parts": [
                        {"inline_data": {"mime_type": mime_type, "data": image_b64}},
                        {"text": full_prompt},
                    ]
                }
            ],
            "generationConfig": generation_config,
        }

        # Retry loop (issue #476): network-layer failures (timeout, connection
        # error — httpx.RequestError) and Gemini 5xx responses are transient
        # and worth one more try. 4xx responses (rate limit, auth, bad
        # request) are raised immediately without a retry.
        response: httpx.Response | None = None
        attempts = 1 + self.vision_max_retries
        for attempt in range(attempts):
            # Each attempt is capped at the per-attempt timeout OR what is left
            # of the caller's request budget (issue #481), whichever is smaller.
            attempt_timeout = self.vision_timeout
            if time_remaining is not None:
                left = time_remaining()
                if left <= 0:
                    raise ProviderUnavailableError(
                        f"Gemini [{self.model}] vision skipped: request budget exhausted",
                        kind="timeout",
                    )
                attempt_timeout = min(attempt_timeout, left)
            try:
                response = await self._client.post(
                    url,
                    json=payload,
                    headers=self._auth_headers,
                    timeout=attempt_timeout,
                )
                response.raise_for_status()
                break
            except httpx.HTTPStatusError as e:
                full_body = e.response.text if hasattr(e.response, "text") else str(e)
                error_body = full_body[:500]
                status = e.response.status_code
                if (
                    status in _TRANSIENT_STATUS_CODES
                    and attempt < attempts - 1
                    and self._budget_allows_retry(time_remaining)
                ):
                    logger.warning(
                        f"Gemini [{self.model}] vision attempt {attempt + 1}/{attempts} "
                        f"got HTTP {status}, retrying after {self.vision_retry_backoff}s"
                    )
                    await asyncio.sleep(self.vision_retry_backoff)
                    continue
                # See `complete()` for why classification uses the full body.
                kind = _classify_http_error(status, full_body)
                if status == 429:
                    raise ProviderUnavailableError(
                        f"Gemini [{self.model}] vision rate limit 429: {error_body}",
                        kind=kind,
                        status_code=status,
                    ) from e
                raise ProviderUnavailableError(
                    f"Gemini [{self.model}] vision API error {status}: "
                    f"{error_body}",
                    kind=kind,
                    status_code=status,
                ) from e
            except httpx.RequestError as e:
                if attempt < attempts - 1 and self._budget_allows_retry(time_remaining):
                    logger.warning(
                        f"Gemini [{self.model}] vision attempt {attempt + 1}/{attempts} "
                        f"failed with {type(e).__name__}, retrying after "
                        f"{self.vision_retry_backoff}s"
                    )
                    await asyncio.sleep(self.vision_retry_backoff)
                    continue
                vision_kind: ProviderFailureKind = (
                    "timeout" if isinstance(e, httpx.TimeoutException) else "network"
                )
                raise ProviderUnavailableError(
                    f"Gemini [{self.model}] vision connection error: {type(e).__name__}: {e}",
                    kind=vision_kind,
                ) from e

        assert response is not None  # loop always ends via break or raise

        data = response.json()
        try:
            text = data["candidates"][0]["content"]["parts"][0]["text"]
        except (KeyError, IndexError) as e:
            raise StructuredOutputError(f"Unexpected Gemini response format: {data}") from e

        if not response_schema:
            return str(text)

        try:
            cleaned = text.strip()
            if cleaned.startswith("```json"):
                cleaned = cleaned[7:]
            if cleaned.startswith("```"):
                cleaned = cleaned[3:]
            if cleaned.endswith("```"):
                cleaned = cleaned[:-3]
            cleaned = cleaned.strip()

            parsed = json.loads(cleaned)
            result: T = response_schema.model_validate(parsed)
            return result
        except json.JSONDecodeError as e:
            raise StructuredOutputError(f"Failed to parse JSON: {text}") from e
        except ValidationError as e:
            raise StructuredOutputError(f"Schema validation failed: {e}") from e

    async def video_complete(
        self,
        prompt: str,
        video_url: str,
        response_schema: type[T] | None = None,
        temperature: float = 0.3,
    ) -> T | str:
        """Generate a completion from a public video URL + text prompt (issue #528).

        Gemini fetches and watches the video itself (visual + audio), so
        nothing is downloaded or transcribed here. One attempt, on the
        dedicated ``video_timeout``: a retry would double a slow, billed call.
        A private / removed / age-restricted / nonexistent video comes back
        as HTTP 400, or as a 403 whose body doesn't point at the key or project
        (``_is_video_access_denied``); both are classified ``bad_request``.
        """
        url = f"{self.BASE_URL}/models/{self.model}:generateContent"

        full_prompt = prompt
        if response_schema:
            schema_json = json.dumps(response_schema.model_json_schema(), indent=2)
            full_prompt = f"""{prompt}

Respond with valid JSON matching this schema:
```json
{schema_json}
```

Return ONLY the JSON, no markdown formatting or extra text."""

        generation_config: dict[str, Any] = {
            "temperature": temperature,
            "topP": 0.95,
            "topK": 40,
            # ~66 tokens/frame instead of ~258 — keeps a Short near half a cent.
            "mediaResolution": "MEDIA_RESOLUTION_LOW",
        }
        if response_schema:
            generation_config["responseMimeType"] = "application/json"

        payload: dict[str, Any] = {
            "contents": [
                {
                    "parts": [
                        {"file_data": {"file_uri": video_url}},
                        {"text": full_prompt},
                    ]
                }
            ],
            "generationConfig": generation_config,
        }

        try:
            response = await self._client.post(
                url,
                json=payload,
                headers=self._auth_headers,
                timeout=self.video_timeout,
            )
            response.raise_for_status()
        except httpx.HTTPStatusError as e:
            full_body = e.response.text if hasattr(e.response, "text") else str(e)
            status = e.response.status_code
            video_error_kind = _classify_http_error(status, full_body)
            if _is_video_access_denied(status, full_body):
                # Not an account failure: reported as `bad_request` so the
                # caller says "can't open that video" and AIManager does not
                # burn the fallback key on a video that no key could read.
                video_error_kind = "bad_request"
            raise ProviderUnavailableError(
                f"Gemini [{self.model}] video API error {status}: {full_body[:500]}",
                kind=video_error_kind,
                status_code=status,
            ) from e
        except httpx.RequestError as e:
            video_kind: ProviderFailureKind = (
                "timeout" if isinstance(e, httpx.TimeoutException) else "network"
            )
            raise ProviderUnavailableError(
                f"Gemini [{self.model}] video connection error: {type(e).__name__}: {e}",
                kind=video_kind,
            ) from e

        data = response.json()
        try:
            text = data["candidates"][0]["content"]["parts"][0]["text"]
        except (KeyError, IndexError) as e:
            raise StructuredOutputError(f"Unexpected Gemini response format: {data}") from e

        if not response_schema:
            return str(text)

        try:
            cleaned = text.strip()
            if cleaned.startswith("```json"):
                cleaned = cleaned[7:]
            if cleaned.startswith("```"):
                cleaned = cleaned[3:]
            if cleaned.endswith("```"):
                cleaned = cleaned[:-3]
            cleaned = cleaned.strip()

            parsed = json.loads(cleaned)
            result: T = response_schema.model_validate(parsed)
            return result
        except json.JSONDecodeError as e:
            raise StructuredOutputError(f"Failed to parse JSON: {text}") from e
        except ValidationError as e:
            raise StructuredOutputError(f"Schema validation failed: {e}") from e

    async def stream_complete(
        self,
        prompt: str,
        temperature: float = 0.7,
    ) -> AsyncIterator[str]:
        """Stream tokens using Gemini streamGenerateContent SSE endpoint."""
        url = f"{self.BASE_URL}/models/{self.model}:streamGenerateContent"

        generation_config: dict[str, Any] = {
            "temperature": temperature,
            "topP": 0.95,
            "topK": 40,
        }

        payload: dict[str, Any] = {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": generation_config,
        }

        try:
            async with self._client.stream(
                "POST",
                url,
                json=payload,
                params={"alt": "sse"},
                headers=self._auth_headers,
            ) as response:
                if response.is_error:
                    # A streamed error body is unread, and once this context
                    # exits it can never be read: `.text` in the handler below
                    # raised ResponseNotRead/StreamClosed, which escaped as an
                    # unclassified error and cost a spend-capped Gemini its
                    # quota_exhausted kind (#732).
                    await response.aread()
                response.raise_for_status()
                async for line in response.aiter_lines():
                    if not line.startswith("data: "):
                        continue
                    json_str = line[6:]  # strip 'data: ' prefix
                    if not json_str.strip():
                        continue
                    try:
                        chunk_data = json.loads(json_str)
                        text = chunk_data["candidates"][0]["content"]["parts"][0]["text"]
                        yield text
                    except (json.JSONDecodeError, KeyError, IndexError):
                        continue
        except httpx.HTTPStatusError as e:
            if e.response.status_code == 429:
                # The body was read inside the stream context above (#732).
                full_body = e.response.text
                error_body = full_body[:500]
                logger.warning(
                    f"Gemini [{self.model}] stream hit 429 rate limit, cascading: "
                    f"{error_body[:200]}"
                )
                # See `complete()` for why classification uses the full body.
                raise ProviderUnavailableError(
                    f"Gemini stream rate limit exceeded: {error_body}",
                    kind=_classify_http_error(429, full_body),
                    status_code=429,
                ) from e
            # Non-429 HTTP errors: fallback to non-streaming on same model
            logger.warning(
                f"Gemini [{self.model}] stream failed "
                f"(status={e.response.status_code}), falling back to non-streaming"
            )
            result = await self.complete(prompt=prompt, temperature=temperature)
            text = result if isinstance(result, str) else str(result)
            yield text
        except httpx.RequestError as e:
            logger.warning(
                f"Gemini [{self.model}] stream connection error, "
                f"falling back to non-streaming: {e}"
            )
            result = await self.complete(prompt=prompt, temperature=temperature)
            text = result if isinstance(result, str) else str(result)
            yield text

    def _budget_allows_retry(self, time_remaining: Callable[[], float] | None) -> bool:
        """True if a vision retry still fits in the caller's budget."""
        if time_remaining is None:
            return True
        left_after_backoff = time_remaining() - self.vision_retry_backoff
        if left_after_backoff < _MIN_VISION_ATTEMPT_SECONDS:
            logger.warning(
                f"Gemini [{self.model}] vision retry skipped: {left_after_backoff:.1f}s of "
                f"request budget would be left, need {_MIN_VISION_ATTEMPT_SECONDS:.0f}s"
            )
            return False
        return True

    async def is_available(self) -> bool:
        """Check if Gemini API is reachable.

        Returns True on 200 and 429 (rate-limited but reachable) so the
        manager lets complete()/stream_complete() run and cascade on
        ProviderUnavailableError instead of silently skipping the provider.
        """
        try:
            url = f"{self.BASE_URL}/models/{self.model}"
            response = await self._client.get(
                url,
                headers=self._auth_headers,
                timeout=_AVAILABILITY_TIMEOUT_SECONDS,
            )
            if response.status_code == 200:
                return True
            if response.status_code == 429:
                # Rate-limited but API key and model are valid — let the
                # caller attempt the request so the manager can cascade.
                logger.info(
                    f"Gemini [{self.model}] availability check got 429 (rate-limited), "
                    "treating as available for cascade"
                )
                return True
            logger.warning(
                f"Gemini [{self.model}] availability check failed "
                f"(status={response.status_code})"
            )
            return False
        except httpx.RequestError as e:
            logger.warning(
                f"Gemini [{self.model}] availability check connection error: {type(e).__name__}: {e}"
            )
            return False

    async def close(self) -> None:
        """Close the HTTP client."""
        await self._client.aclose()
