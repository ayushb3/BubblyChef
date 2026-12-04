"""Which platform a recipe link came from (Kitchen Answers PRD, "Import").

``recipes.source_platform`` used to hold a display name picked in the browser
("AllRecipes", "YouTube", or a bare hostname). The taste work in week 3 needs a
small fixed set it can group by, so every import now writes one of these four.
The display label is derived from it (and from ``source_url``) in the UI.
"""

from __future__ import annotations

from typing import Literal
from urllib.parse import urlparse

SourcePlatform = Literal["tiktok", "instagram", "youtube", "web"]

# Registrable domains per platform. A host counts when it is one of these or a
# subdomain of one (vm.tiktok.com, m.youtube.com), never a lookalike
# (nottiktok.com, tiktok.com.evil.example).
_PLATFORM_DOMAINS: dict[SourcePlatform, tuple[str, ...]] = {
    "tiktok": ("tiktok.com",),
    "instagram": ("instagram.com", "instagr.am"),
    "youtube": ("youtube.com", "youtu.be", "youtube-nocookie.com"),
}


def _host_matches(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def classify_source_platform(url: str) -> SourcePlatform:
    """Return the platform a link belongs to; anything not a known platform is ``web``."""
    try:
        host = (urlparse(url.strip()).hostname or "").lower()
    except ValueError:
        return "web"
    for platform, domains in _PLATFORM_DOMAINS.items():
        if any(_host_matches(host, d) for d in domains):
            return platform
    return "web"
