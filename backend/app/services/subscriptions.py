from __future__ import annotations

import asyncio
import logging

import asyncpg

from app.database import get_pool
from app.services.media_locks import lock_media_urls
from app.services import bikes as bikes_service
from app.services.secrets import decrypt_park_token

logger = logging.getLogger(__name__)


async def _schedule_expired_trials(conn: asyncpg.Connection) -> None:
    # Trial access ends at trial_ends_at. Retention lasts three more days.
    await conn.execute(
        """
        UPDATE parks
        SET trial_delete_at = trial_ends_at + INTERVAL '3 days'
        WHERE trial_started_at IS NOT NULL
          AND subscription_started_at IS NULL
          AND trial_ends_at <= NOW()
          AND trial_delete_at IS NULL
          AND trial_auto_delete_cancelled_at IS NULL
        """
    )


async def _delete_due_trial_parks(conn: asyncpg.Connection) -> list[tuple[int, str | None]]:
    deleted: list[tuple[int, str | None]] = []
    while True:
        park = await conn.fetchrow(
            """
            SELECT id, bot_token
            FROM parks
            WHERE trial_started_at IS NOT NULL
              AND subscription_started_at IS NULL
              AND subscription_expires_at IS NULL
              AND trial_delete_at <= NOW()
              AND trial_auto_delete_cancelled_at IS NULL
            ORDER BY trial_delete_at
            LIMIT 1
            FOR UPDATE SKIP LOCKED
            """
        )
        if not park:
            break

        park_id = int(park["id"])
        # Re-check the complete eligibility predicate while holding the row lock.
        eligible = await conn.fetchval(
            """
            SELECT EXISTS (
                SELECT 1 FROM parks
                WHERE id = $1
                  AND trial_started_at IS NOT NULL
                  AND subscription_started_at IS NULL
                  AND subscription_expires_at IS NULL
                  AND trial_delete_at <= NOW()
                  AND trial_auto_delete_cancelled_at IS NULL
            )
            """,
            park_id,
        )
        if not eligible:
            continue

        bike_rows = await conn.fetch(
            "SELECT photos, videos FROM bikes WHERE park_id = $1", park_id
        )
        point_rows = await conn.fetch(
            "SELECT photos FROM map_points WHERE park_id = $1", park_id
        )
        urls: set[str] = set()
        for row in bike_rows:
            urls.update(str(u) for u in (row["photos"] or []) if u)
            urls.update(str(u) for u in (row["videos"] or []) if u)
        for row in point_rows:
            urls.update(str(u) for u in (row["photos"] or []) if u)

        await lock_media_urls(conn, urls)
        await conn.execute("DELETE FROM parks WHERE id = $1", park_id)
        for url in sorted(urls):
            await bikes_service.queue_media_cleanup_in_transaction(conn, park_id, url)
        deleted.append((park_id, decrypt_park_token(park["bot_token"])))

    return deleted


async def subscription_lifecycle_worker() -> None:
    while True:
        try:
            async with get_pool().acquire() as conn:
                async with conn.transaction():
                    await _schedule_expired_trials(conn)
                    deleted = await _delete_due_trial_parks(conn)
                for park_id, token in deleted:
                    # Best-effort webhook removal; DB deletion and media queue are durable.
                    try:
                        from app.bot.bot import remove_park_bot
                        await remove_park_bot(park_id, token)
                    except Exception:
                        logger.exception("Could not remove webhook for auto-deleted park %s", park_id)
                if deleted:
                    logger.info("Automatically deleted %s expired trial parks", len(deleted))
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Subscription lifecycle worker failed")
        await asyncio.sleep(60)
