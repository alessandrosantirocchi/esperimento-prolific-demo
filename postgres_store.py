"""Persistent PostgreSQL event storage; no local fallback on failure."""
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import lru_cache
import json
import sqlite3

import psycopg
from psycopg_pool import ConnectionPool, PoolTimeout


@lru_cache(maxsize=1)
def _pool(dsn):
    return ConnectionPool(
        conninfo=dsn, min_size=0, max_size=5, timeout=15, open=True,
        kwargs={"connect_timeout": 10, "sslmode": "require", "prepare_threshold": None},
        check=ConnectionPool.check_connection,
    )


@contextmanager
def _connection(dsn):
    try:
        with _pool(dsn).connection() as conn:
            yield conn
    except (psycopg.Error, PoolTimeout):
        # Keep existing error handlers working; never expose credentials or SQL.
        raise sqlite3.DatabaseError("Persistent event storage unavailable") from None


def _lock(conn, session_id):
    # The same transaction lock is acquired by writers and deletion.
    conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (session_id,))


def _write(conn, session_id, events):
    from event_store import SessionDeletedError
    _lock(conn, session_id)
    if conn.execute(
        "SELECT 1 FROM instalab_private.deleted_sessions WHERE session_id=%s", (session_id,)
    ).fetchone():
        raise SessionDeletedError("This session was deleted")
    with conn.cursor() as cur:
        cur.executemany(
            """INSERT INTO instalab_private.events
            (session_id,event_id,participant_id,event_type,server_received_ts,payload)
            VALUES (%s,%s,%s,%s,%s,%s)
            ON CONFLICT (session_id,event_id) DO NOTHING""",
            [(session_id, e["event_id"], e["participant_id"], e["event_type"],
              e["server_received_ts"], json.dumps(e, ensure_ascii=False)) for e in events],
        )


def save_events(dsn, session_id, events):
    with _connection(dsn) as conn:
        _write(conn, session_id, events)


def is_session_deleted(dsn, session_id):
    with _connection(dsn) as conn:
        return conn.execute(
            "SELECT 1 FROM instalab_private.deleted_sessions WHERE session_id=%s", (session_id,)
        ).fetchone() is not None


def read_events(dsn):
    with _connection(dsn) as conn:
        return [dict(json.loads(payload), session_id=session_id)
                for session_id, payload in conn.execute(
                    "SELECT session_id,payload FROM instalab_private.events ORDER BY ingest_id")]


def delete_sessions(dsn, selected):
    with _connection(dsn) as conn:
        for session_id in sorted(selected):
            _lock(conn, session_id)
        count = conn.execute(
            "SELECT COUNT(DISTINCT session_id),COUNT(*) FROM instalab_private.events WHERE session_id=ANY(%s)",
            (selected,),
        ).fetchone()
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO instalab_private.deleted_sessions VALUES (%s,%s) ON CONFLICT DO NOTHING",
                [(s, datetime.now(timezone.utc).isoformat()) for s in selected],
            )
        conn.execute("DELETE FROM instalab_private.events WHERE session_id=ANY(%s)", (selected,))
        return {"sessions": count[0], "events": count[1]}


def restore_events(dsn, events):
    """Atomic restore; duplicate IDs are ignored, deleted sessions rejected."""
    from collections import defaultdict
    grouped = defaultdict(list)
    for event in events:
        grouped[event["session_id"]].append(event)
    with _connection(dsn) as conn:
        for session_id in sorted(grouped):
            _lock(conn, session_id)
        # Preserve the exported event order, even when sessions are interleaved.
        for event in events:
            _write(conn, event["session_id"], [event])
