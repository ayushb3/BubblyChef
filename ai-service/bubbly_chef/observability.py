"""Error reporting for the AI service (Kitchen Answers PRD, "Production before friends").

Sentry starts only when ``BUBBLY_SENTRY_DSN`` is set, so local dev, tests and
CI run with no keys and no network calls. Nothing that is content leaves the
service: no request bodies (pantry items, chat text, receipts), no headers or
cookies, no IPs, and no local variables from stack frames. An event keeps the
stack trace, the route and the deploy.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from bubbly_chef.config import Settings

logger = logging.getLogger(__name__)


def init_sentry(settings: Settings) -> bool:
    """Start Sentry if a DSN is configured. Returns whether it started."""
    if not settings.sentry_dsn:
        return False

    import sentry_sdk

    sentry_sdk.init(
        dsn=settings.sentry_dsn,
        environment=settings.sentry_environment,
        release=settings.resolved_git_sha,
        traces_sample_rate=settings.sentry_traces_sample_rate,
        send_default_pii=False,
        max_request_body_size="never",
        include_local_variables=False,
    )
    logger.info("Sentry error reporting enabled (environment=%s)", settings.sentry_environment)
    return True
