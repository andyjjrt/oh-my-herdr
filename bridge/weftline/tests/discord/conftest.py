"""Shared pytest fixtures (from andyjjrt/rosetta) for the Discord front end tests."""

from __future__ import annotations

import pytest


@pytest.fixture
def anyio_backend() -> str:
    """Run all @pytest.mark.anyio tests on asyncio only."""
    return "asyncio"
