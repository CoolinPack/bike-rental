from datetime import datetime, timedelta, timezone

import logging
from decimal import Decimal

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.database import get_db
from app.models.schemas import (
    ChangePlanRequest,
    ExtendSubscriptionRequest,
    MyRevenueSummary,
    ParkCreate,
    ParkItem,
    ParkListResponse,
    ParkRevenueItem,
    ParkUpdate,
    PaymentConfirmRequest,
    PaymentRequestCreate,
    PaymentRequestItem,
    SuperAdminSummary,
)
from app.security import UserContext, require_super_admin
from app.bot.bot import configure_park_bot, remove_park_bot
from app.config import settings
from app.services import parks as parks_service
from app.services import bikes as bikes_service
from app.services.media_locks import lock_media_urls
from app.services.secrets import park_token_fingerprint

router = APIRouter(prefix="/super", tags=["super_admin"])
logger = logging.getLogger(__name__)


# ============ PARKS ============

@router.get("/parks", response_model=ParkListResponse)
async def list_parks(
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    rows = await parks_service.list_parks(db)

    items = [
        ParkItem(
            id=r["id"],
            name=r["name"],
            owner_telegram_id=r["owner_telegram_id"],
            subscription_plan=r["subscription_plan"],
            subscription_expires_at=r["subscription_expires_at"],
            custom_price_usd=r["custom_price_usd"],
            discount_percent=r["discount_percent"],
            referred_by_park_id=r["referred_by_park_id"],
            is_active=r["is_active"],
            created_at=r["created_at"],
            bikes_count=int(r["bikes_count"]),
            bookings_count=int(r["bookings_count"]),
            revenue_usd=Decimal(str(r["revenue_usd"])),
            bot_token_configured=bool(r["bot_token_configured"]),
            trial_days=r["trial_days"],
            trial_started_at=r["trial_started_at"],
            trial_ends_at=r["trial_ends_at"],
            trial_delete_at=r["trial_delete_at"],
            trial_auto_delete_cancelled_at=r["trial_auto_delete_cancelled_at"],
            subscription_started_at=r["subscription_started_at"],
        )
        for r in rows
    ]

    return ParkListResponse(items=items, total=len(items))


@router.post("/parks", status_code=status.HTTP_201_CREATED)
async def create_park(
    data: ParkCreate,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    if data.trial_days not in (7, 14):
        raise HTTPException(400, "trial_days must be 7 or 14")

    if data.bot_token:
        if not settings.park_token_encryption_key:
            raise HTTPException(503, "PARK_TOKEN_ENCRYPTION_KEY не задан в настройках backend")
        if not settings.use_webhook or not settings.webhook_url:
            raise HTTPException(
                503,
                "Для подключения ботов включите USE_WEBHOOK=true "
                "и задайте WEBHOOK_URL в Render",
            )

        duplicate = await db.fetchval(
            "SELECT id FROM parks WHERE bot_token_fingerprint = $1",
            park_token_fingerprint(data.bot_token),
        )

        if duplicate:
            raise HTTPException(
                409,
                f"Этот Telegram-бот уже подключён к парку ID {duplicate}",
            )

        try:
            from aiogram import Bot

            check_bot = Bot(token=data.bot_token)

            try:
                await check_bot.get_me()
            finally:
                await check_bot.session.close()

        except Exception as e:
            raise HTTPException(
                400,
                f"Telegram не принял токен бота: {e}",
            )

    try:
        park_id = await parks_service.create_park(db, data)

    except asyncpg.UniqueViolationError:
        raise HTTPException(
            409,
            "Парк с таким Telegram ID владельца уже существует",
        )

    bot_configured = False
    setup_error = None

    if data.bot_token:
        try:
            await configure_park_bot(
                park_id,
                data.bot_token,
                settings.webhook_url,
            )
            bot_configured = True

        except Exception as e:
            setup_error = str(e)

            logger.exception(
                "Park %s created but tenant bot setup failed",
                park_id,
            )

    return {
        "id": park_id,
        "bot_configured": bot_configured,
        "warning": setup_error,
    }


@router.get("/parks/{park_id}")
async def get_park(
    park_id: int,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    park = await parks_service.get_park(db, park_id)

    if not park:
        raise HTTPException(404, "Park not found")

    # Never return the secret bot token through the API.
    park["bot_token_configured"] = bool(park.get("bot_token"))
    park.pop("bot_token", None)

    return park


@router.patch("/parks/{park_id}")
async def update_park(
    park_id: int,
    data: ParkUpdate,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    park = await parks_service.get_park(db, park_id)

    if not park:
        raise HTTPException(404, "Park not found")

    if data.owner_telegram_id is not None:
        owner_conflict = await db.fetchval(
            """
            SELECT id
            FROM parks
            WHERE owner_telegram_id = $1
              AND id <> $2
            """,
            data.owner_telegram_id,
            park_id,
        )

        if owner_conflict:
            raise HTTPException(
                409,
                f"Telegram ID владельца уже привязан к парку ID {owner_conflict}",
            )

    new_token = data.bot_token.strip() if data.bot_token else None
    token_submitted = bool(new_token)

    old_token = park.get("bot_token")
    token_changed = token_submitted and new_token != old_token

    if token_changed:
        if not settings.park_token_encryption_key:
            raise HTTPException(503, "PARK_TOKEN_ENCRYPTION_KEY не задан в настройках backend")
        if not settings.use_webhook or not settings.webhook_url:
            raise HTTPException(
                503,
                "Для подключения ботов включите USE_WEBHOOK=true "
                "и задайте WEBHOOK_URL в Render",
            )

        duplicate = await db.fetchval(
            """
            SELECT id
            FROM parks
            WHERE bot_token_fingerprint = $1
              AND id <> $2
            """,
            park_token_fingerprint(new_token),
            park_id,
        )

        if duplicate:
            raise HTTPException(
                409,
                f"Этот Telegram-бот уже подключён к парку ID {duplicate}",
            )

        try:
            from aiogram import Bot

            check_bot = Bot(token=new_token)

            try:
                await check_bot.get_me()
            finally:
                await check_bot.session.close()

        except Exception as e:
            raise HTTPException(
                400,
                f"Telegram не принял новый токен бота: {e}",
            )

        # Detach the old bot before saving the new token.
        if old_token:
            try:
                await remove_park_bot(park_id, old_token)

            except Exception as e:
                logger.exception(
                    "Could not detach old bot for park %s",
                    park_id,
                )

                raise HTTPException(
                    502,
                    f"Не удалось отключить старого бота: {e}",
                )

    try:
        await parks_service.update_park(db, park_id, data)

    except asyncpg.UniqueViolationError:
        raise HTTPException(
            409,
            "Парк с таким Telegram ID владельца уже существует",
        )

    bot_configured = bool(old_token and not token_submitted)
    setup_error = None

    if token_submitted:
        try:
            await configure_park_bot(
                park_id,
                new_token,
                settings.webhook_url,
            )

            bot_configured = True

        except Exception as e:
            setup_error = str(e)

            logger.exception(
                "Park %s token saved but tenant bot setup failed",
                park_id,
            )

            bot_configured = False

    return {
        "ok": True,
        "bot_configured": bot_configured,
        "warning": setup_error,
    }


@router.delete(
    "/parks/{park_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_park(
    park_id: int,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    park = await parks_service.get_park(db, park_id)

    if not park:
        raise HTTPException(404, "Park not found")

    # Remove Telegram webhook using the saved token. This is best-effort and
    # remains outside the database transaction, as in the previous behavior.
    if park.get("bot_token"):
        try:
            await remove_park_bot(park_id, park["bot_token"])
        except Exception:
            logger.exception(
                "Could not remove Telegram webhook for deleted park %s", park_id
            )
    else:
        try:
            await remove_park_bot(park_id)
        except Exception:
            logger.exception(
                "Could not clean cached Telegram bot for park %s", park_id
            )

    # Park row lock serializes this cascade with every bike/media mutation.
    # URL locks + queue insert + cascade are one transaction, so the worker
    # cannot observe a queued URL while the bike rows still exist.
    async with db.transaction():
        locked_park = await db.fetchrow(
            "SELECT id FROM parks WHERE id = $1 FOR UPDATE", park_id
        )
        if not locked_park:
            raise HTTPException(404, "Park not found")

        media_rows = await db.fetch(
            "SELECT photos, videos FROM bikes WHERE park_id = $1", park_id
        )
        map_media_rows = await db.fetch(
            "SELECT photos FROM map_points WHERE park_id = $1", park_id
        )
        media_urls: set[str] = set()
        for row in media_rows:
            media_urls.update(str(url) for url in (row["photos"] or []) if url)
            media_urls.update(str(url) for url in (row["videos"] or []) if url)

        for row in map_media_rows:
            media_urls.update(str(url) for url in (row["photos"] or []) if url)

        await lock_media_urls(db, media_urls)
        await parks_service.delete_park(db, park_id)

        # Reuse the same cross-park usage check as ordinary bike deletion.
        # URLs still referenced by another park are deliberately not queued.
        for media_url in sorted(media_urls):
            await bikes_service.queue_media_cleanup_in_transaction(
                db, park_id, media_url
            )


# ============ TRIAL / SUBSCRIPTION LIFECYCLE ============

@router.post("/parks/{park_id}/activate-subscription")
async def activate_trial_subscription(
    park_id: int,
    data: ExtendSubscriptionRequest,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    if data.months not in (1, 2, 3):
        raise HTTPException(400, "months must be 1, 2 or 3")
    now = datetime.now(timezone.utc)
    async with db.transaction():
        park = await db.fetchrow(
            "SELECT id, subscription_expires_at FROM parks WHERE id = $1 FOR UPDATE",
            park_id,
        )
        if not park:
            raise HTTPException(404, "Park not found")
        current = park["subscription_expires_at"]
        if current is None or current < now:
            current = now
        new_expires = current + timedelta(days=30 * data.months)
        await db.execute(
            """
            UPDATE parks
            SET subscription_started_at = COALESCE(subscription_started_at, $2),
                subscription_expires_at = $3,
                trial_delete_at = NULL,
                trial_auto_delete_cancelled_at = COALESCE(trial_auto_delete_cancelled_at, $2),
                is_active = TRUE
            WHERE id = $1
            """,
            park_id, now, new_expires,
        )
    return {"ok": True, "subscription_expires_at": new_expires}


@router.post("/parks/{park_id}/cancel-trial-auto-delete")
async def cancel_trial_auto_delete(
    park_id: int,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    result = await db.execute(
        """
        UPDATE parks
        SET trial_auto_delete_cancelled_at = NOW(), trial_delete_at = NULL
        WHERE id = $1 AND trial_started_at IS NOT NULL
          AND subscription_started_at IS NULL
        """,
        park_id,
    )
    if result.endswith("0"):
        raise HTTPException(404, "Active expired trial not found")
    return {"ok": True, "retained": True, "access_blocked": True}


# ============ PAYMENTS ============

@router.post(
    "/parks/{park_id}/payments",
    status_code=status.HTTP_201_CREATED,
)
async def create_payment_request(
    park_id: int,
    data: PaymentRequestCreate,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    if data.months not in (1, 3):
        raise HTTPException(400, "months must be 1 or 3")

    try:
        req_id = await parks_service.create_payment_request(
            db,
            park_id,
            data.months,
        )

    except ValueError as e:
        raise HTTPException(404, str(e))

    return {"id": req_id}


@router.get(
    "/payments",
    response_model=list[PaymentRequestItem],
)
async def list_payments(
    status_filter: str | None = Query(default=None, alias="status"),
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    rows = await parks_service.list_payment_requests(
        db,
        status_filter,
    )

    return [
        PaymentRequestItem(
            id=r["id"],
            park_id=r["park_id"],
            park_name=r["park_name"],
            amount_usd=Decimal(str(r["amount_usd"])),
            months=r["months"],
            status=r["status"],
            requested_at=r["requested_at"],
            confirmed_at=r["confirmed_at"],
        )
        for r in rows
    ]


@router.post("/payments/{request_id}/confirm")
async def confirm_payment(
    request_id: int,
    data: PaymentConfirmRequest,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    try:
        result = await parks_service.confirm_payment(
            db,
            request_id,
            data.amount_usd,
        )

    except ValueError as e:
        raise HTTPException(400, str(e))

    return result


@router.post("/payments/{request_id}/reject")
async def reject_payment(
    request_id: int,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    row = await db.fetchrow(
        "SELECT status FROM payment_requests WHERE id = $1",
        request_id,
    )

    if not row:
        raise HTTPException(404, "Payment request not found")

    if row["status"] != "pending":
        raise HTTPException(
            400,
            f"Payment request is {row['status']}",
        )

    await db.execute(
        """
        UPDATE payment_requests
        SET status = 'rejected'
        WHERE id = $1
        """,
        request_id,
    )

    return {"ok": True}


# ============ ANALYTICS ============

@router.get("/summary", response_model=SuperAdminSummary)
async def summary(
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    data = await parks_service.super_admin_summary(db)

    return SuperAdminSummary(**data)


# ============ SaaS MANAGEMENT ============

@router.post("/parks/{park_id}/change-plan")
async def change_plan(
    park_id: int,
    data: ChangePlanRequest,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    try:
        result = await parks_service.change_plan(
            db,
            park_id,
            data.new_plan,
        )

    except PermissionError as e:
        raise HTTPException(404, str(e))

    except ValueError as e:
        raise HTTPException(400, str(e))

    return result


@router.post("/parks/{park_id}/extend")
async def extend_subscription(
    park_id: int,
    data: ExtendSubscriptionRequest,
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    if data.months not in (1, 3):
        raise HTTPException(400, "months must be 1 or 3")

    try:
        result = await parks_service.extend_subscription(
            db,
            park_id,
            data.months,
        )

    except PermissionError as e:
        raise HTTPException(404, str(e))

    except ValueError as e:
        raise HTTPException(400, str(e))

    return result


@router.get(
    "/my-revenue",
    response_model=MyRevenueSummary,
)
async def my_revenue(
    ctx: UserContext = Depends(require_super_admin),
    db: asyncpg.Connection = Depends(get_db),
):
    data = await parks_service.my_revenue_summary(db)

    return MyRevenueSummary(
        total_confirmed_revenue=data["total_confirmed_revenue"],
        this_month_revenue=data["this_month_revenue"],
        parks_total=data["parks_total"],
        parks_active=data["parks_active"],
        parks_expired=data["parks_expired"],
        parks_disabled=data["parks_disabled"],
        parks=[
            ParkRevenueItem(**p)
            for p in data["parks"]
        ],
    )
