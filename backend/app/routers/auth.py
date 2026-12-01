from datetime import datetime, timezone

import asyncpg
from fastapi import APIRouter, Depends

from app.database import get_db
from app.models.schemas import MeResponse, TelegramUser
from app.security import UserContext, get_current_user

router = APIRouter(prefix="/auth", tags=["auth"])


@router.get("/me", response_model=MeResponse)
async def me(
    ctx: UserContext = Depends(get_current_user),
    db: asyncpg.Connection = Depends(get_db),
):
    access_active = True
    blocked_reason = None
    trial_ends_at = None
    trial_delete_at = None
    subscription_expires_at = None
    park_name = None

    if ctx.park_id is not None and not ctx.is_super_admin:
        row = await db.fetchrow(
            """
            SELECT name, is_active, trial_started_at, trial_ends_at,
                   trial_delete_at, subscription_started_at, subscription_expires_at
            FROM parks WHERE id = $1
            """,
            ctx.park_id,
        )
        if not row:
            access_active = False
            blocked_reason = "Парк не найден или отключён."
        else:
            park_name = row["name"]
            trial_ends_at = row["trial_ends_at"]
            trial_delete_at = row["trial_delete_at"]
            subscription_expires_at = row["subscription_expires_at"]
            now = datetime.now(timezone.utc)
            if not row["is_active"]:
                access_active = False
                blocked_reason = "Доступ к парку отключён администратором."
            elif row["trial_started_at"] is not None and row["subscription_started_at"] is None:
                if row["trial_ends_at"] is None or row["trial_ends_at"] <= now:
                    access_active = False
                    blocked_reason = "Пробный период завершён. Ожидается решение администратора."
            elif row["subscription_expires_at"] is None or row["subscription_expires_at"] <= now:
                access_active = False
                blocked_reason = "Срок подписки истёк. Доступ приостановлен."

    return MeResponse(
        telegram_id=ctx.telegram_id,
        role=ctx.role,
        is_super_admin=ctx.is_super_admin,
        park_id=ctx.park_id,
        park_name=park_name,
        access_active=access_active,
        access_blocked_reason=blocked_reason,
        trial_ends_at=trial_ends_at,
        trial_delete_at=trial_delete_at,
        subscription_expires_at=subscription_expires_at,
        user=TelegramUser(**{
            k: ctx.user.get(k)
            for k in ("id", "first_name", "last_name", "username", "language_code")
        }),
    )
