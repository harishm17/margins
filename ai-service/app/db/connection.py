"""Database connection utilities.

Prisma stores DateTime columns as `timestamp(3) without time zone` holding UTC. SQL written
here must produce UTC too: use `UTC_NOW` instead of a plain now call, which would give the database
server's local time.
"""
import asyncio
import json
import random
from datetime import UTC, datetime
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import asyncpg
from app.config import settings

# Query parameters that belong to Prisma's connection string, not to Postgres. The web app and this
# service usually share one DATABASE_URL, and asyncpg rejects them ("unrecognized configuration
# parameter \"schema\"").
_PRISMA_ONLY_PARAMS = frozenset({"schema", "connection_limit", "pool_timeout", "pgbouncer", "socket_timeout"})


def asyncpg_dsn(url: str) -> str:
    """The URL with the Prisma-only query parameters removed; everything else is kept as it is."""
    parts = urlsplit(url)
    if not parts.query:
        return url
    kept = [(key, value) for key, value in parse_qsl(parts.query, keep_blank_values=True) if key not in _PRISMA_ONLY_PARAMS]
    return urlunsplit(parts._replace(query=urlencode(kept)))

# Current UTC time as a plain timestamp, the way Prisma writes it.
UTC_NOW = "(NOW() AT TIME ZONE 'UTC')"


def as_utc(value: datetime | None) -> datetime | None:
    """A timestamp column's value with its zone: rows hold UTC wall time without one."""
    if value is None:
        return None
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value


def json_value(value: Any) -> Any:
    """A jsonb column's value: asyncpg returns it as text."""
    return json.loads(value) if isinstance(value, str) else value


_pool: asyncpg.Pool | None = None
_pool_lock = asyncio.Lock()
# Connections that hold advisory locks for a whole job (app/services/locks.py), kept apart from the main pool.
_lock_pool: asyncpg.Pool | None = None


class _TimedPool(asyncpg.Pool):
    """A pool whose `acquire()` (and so every `fetch`, `execute` and the like, which acquire through it) gives up
    after DB_ACQUIRE_TIMEOUT_SECONDS instead of waiting for a free connection for ever. An explicit `timeout=` wins."""

    __slots__ = ()

    def acquire(self, *, timeout=None):
        return super().acquire(timeout=settings.DB_ACQUIRE_TIMEOUT_SECONDS if timeout is None else timeout)


def _with_acquire_timeout(pool: asyncpg.Pool) -> asyncpg.Pool:
    pool.__class__ = _TimedPool  # same slots, so the swap is allowed; asyncpg offers no pool_class argument
    return pool


async def get_db_pool() -> asyncpg.Pool:
    """Get or create database connection pool."""
    global _pool

    if _pool is None:
        async with _pool_lock:
            if _pool is None:
                _pool = _with_acquire_timeout(await asyncpg.create_pool(
                    asyncpg_dsn(settings.DATABASE_URL),
                    min_size=2,
                    max_size=settings.DB_POOL_MAX_SIZE,
                    command_timeout=settings.DB_COMMAND_TIMEOUT_SECONDS,
                    # So a bare now call or a timestamptz comparison is UTC as well.
                    server_settings={"timezone": "UTC"},
                ))

    return _pool


async def get_lock_pool() -> asyncpg.Pool:
    """The pool for advisory-lock connections (DB_LOCK_POOL_MAX_SIZE). A lock holder keeps its connection for the whole
    job, so these never come out of the main pool."""
    global _lock_pool

    if _lock_pool is None:
        async with _pool_lock:
            if _lock_pool is None:
                _lock_pool = await asyncpg.create_pool(
                    asyncpg_dsn(settings.DATABASE_URL),
                    min_size=0,
                    max_size=settings.DB_LOCK_POOL_MAX_SIZE,
                    command_timeout=settings.DB_COMMAND_TIMEOUT_SECONDS,
                    server_settings={"timezone": "UTC"},
                )

    return _lock_pool


async def close_db_pool():
    """Close the database connection pools."""
    global _pool, _lock_pool, _pool_lock

    if _pool is not None:
        await _pool.close()
        _pool = None
    if _lock_pool is not None:
        await _lock_pool.close()
        _lock_pool = None
    # A lock that has waited is tied to that event loop; start fresh for the next one.
    _pool_lock = asyncio.Lock()


async def execute_query(query: str, *args):
    """Execute a database query."""
    pool = await get_db_pool()
    async with pool.acquire() as conn:
        return await conn.fetch(query, *args)


async def execute_one(query: str, *args):
    """Execute a query and return one result."""
    pool = await get_db_pool()
    async with pool.acquire() as conn:
        return await conn.fetchrow(query, *args)


async def execute_update(query: str, *args):
    """Execute an update/insert query."""
    pool = await get_db_pool()
    async with pool.acquire() as conn:
        return await conn.execute(query, *args)


# Postgres ended one of two transactions that were in each other's way. Nothing of it is stored; it can run again.
LOST_RACE = (asyncpg.DeadlockDetectedError, asyncpg.SerializationError)


async def execute_in_transaction(operations, attempts: int = 1):
    """
    Execute multiple database operations in a transaction.

    Args:
        operations: Async function that takes a connection and performs operations
        attempts: How often to run it when Postgres ends it for a deadlock (40P01) or a serialization race (40001).
            Nothing of an ended run is stored, so `operations` must be safe to run again from the start.

    Returns:
        Result of the operations function

    Example:
        async def insert_chunks(conn):
            for chunk in chunks:
                await conn.execute("INSERT INTO ...", ...)
            return len(chunks)

        result = await execute_in_transaction(insert_chunks)
    """
    pool = await get_db_pool()
    for attempt in range(1, attempts + 1):
        try:
            async with pool.acquire() as conn:
                async with conn.transaction():
                    return await operations(conn)
        except LOST_RACE:
            if attempt == attempts:
                raise
            await asyncio.sleep(random.uniform(0.05, 0.2) * attempt)
