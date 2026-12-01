import asyncio
import logging
import hmac
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from app.bot.bot import (
    delete_webhook,
    shutdown_bot,
    configure_park_bot,
    feed_park_update,
)
from app.bot.reminders import reminder_worker
from app.config import settings
from app.database import close_pool, init_pool
from app.services.secrets import decrypt_park_token, encrypt_legacy_park_tokens, derive_webhook_secret
from app.routers import auth as auth_router
from app.routers import client as client_router
from app.routers import map_points as map_points_router
from app.routers import owner as owner_router
from app.routers import super_admin as super_admin_router
from app.rate_limit import InMemoryRateLimiter

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_pool()

    # Apply migration 008 before deploying this release. Encrypt legacy
    # plaintext tenant tokens once the encryption key is configured.
    from app.database import get_pool
    async with get_pool().acquire() as conn:
        await encrypt_legacy_park_tokens(conn)

    # РџРѕРґРєСљС‡Р°РµРј РѕС‚РґРµР»СЊРЅС‹Рµ Telegram-Р±РѕС‚С‹ РІСЃРµС… РїР°СЂРєРѕРІ, Сѓ РєРѕС‚РѕСЂС‹С… СЃРѕС…СЂР°РЅС‘РЅ С‚РѕРєРµРЅ.
    if settings.use_webhook and settings.webhook_url:
        async with get_pool().acquire() as conn:
            park_bots = await conn.fetch(
                "SELECT id, bot_token FROM parks WHERE bot_token IS NOT NULL AND bot_token <> '' AND is_active = TRUE"
            )
        for park in park_bots:
            try:
                token = decrypt_park_token(park["bot_token"])
                await configure_park_bot(int(park["id"]), token, settings.webhook_url)
                logger.info("Tenant bot webhook configured for park %s", park["id"])
            except Exception:
                logger.exception("Failed to configure Telegram bot for park %s", park["id"])

    # РЎС‚Р°СЂС‹Р№ РѕР±С‰РёР№ Р±РѕС‚ РѕСЃС‚Р°РІР»РµРЅ РґР»СЏ РѕР±СЂР°С‚РЅРѕР№ СЃРѕРІРјРµСЃС‚РёРјРѕСЃС‚Рё.
    # The legacy global webhook is no longer supported. Only tenant webhooks
    # at /tg/webhook/{park_id} are active in this multi-tenant application.
    try:
        await delete_webhook()
    except Exception:
        logger.exception("Failed to delete legacy global webhook")

    # Background jobs: booking reminders and retryable media cleanup.
    from app.services.media_cleanup import media_cleanup_worker
    from app.services.subscriptions import subscription_lifecycle_worker
    reminder_task = asyncio.create_task(reminder_worker())
    media_cleanup_task = asyncio.create_task(media_cleanup_worker())
    subscription_task = asyncio.create_task(subscription_lifecycle_worker())

    try:
        yield
    finally:
        reminder_task.cancel()
        media_cleanup_task.cancel()
        subscription_task.cancel()
        for task in (reminder_task, media_cleanup_task, subscription_task):
            try:
                await task
            except asyncio.CancelledError:
                pass
        await shutdown_bot()
        await close_pool()


app = FastAPI(title="Bike Rental API", lifespan=lifespan)
_rate_limiter = InMemoryRateLimiter()


@app.middleware("http")
async def rate_limit_middleware(request: Request, call_next):
    limited = await _rate_limiter(request)
    if limited is not None:
        return limited
    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth_router.router)
app.include_router(super_admin_router.router)
app.include_router(owner_router.router)
app.include_router(client_router.router)
app.include_router(map_points_router.router)

uploads_path = Path(settings.upload_dir)
uploads_path.mkdir(parents=True, exist_ok=True)
app.mount("/uploads", StaticFiles(directory=uploads_path), name="uploads")


@app.post("/tg/webhook/{park_id}")
async def tg_park_webhook(park_id: int, request: Request):
    """Webhook РѕС‚РґРµР»СЊРЅРѕРіРѕ Telegram-Р±РѕС‚Р° Р°СЂРµРЅРґР°С‚РѕСЂР°."""
    from app.database import get_pool
    async with get_pool().acquire() as conn:
        row = await conn.fetchrow(
            """
            SELECT bot_token, is_active, trial_started_at, trial_ends_at,
                   subscription_started_at, subscription_expires_at
            FROM parks WHERE id = $1
            """,
            park_id,
        )
    if not row or not row["bot_token"]:
        return {"ok": False, "detail": "Park bot not configured"}
    token = decrypt_park_token(row["bot_token"])
    expected = derive_webhook_secret(park_id, token)
    supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token", "")
    if not supplied or not hmac.compare_digest(expected, supplied):
        from fastapi import HTTPException
        raise HTTPException(status_code=403, detail="Invalid Telegram webhook secret")

    # Expired or manually disabled parks cannot use their bot while blocked.
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc)
    active = bool(row["is_active"])
    if row["trial_started_at"] is not None and row["subscription_started_at"] is None:
        active = active and row["trial_ends_at"] is not None and row["trial_ends_at"] > now
    else:
        active = active and row["subscription_expires_at"] is not None and row["subscription_expires_at"] > now
    if not active:
        return {"ok": True}

    await feed_park_update(park_id, token, await request.json())
    return {"ok": True}


@app.post("/tg/webhook")
async def tg_webhook_legacy():
    """Reject the obsolete global webhook; tenant bots use /tg/webhook/{park_id}."""
    from fastapi import HTTPException
    raise HTTPException(status_code=410, detail="Legacy webhook is disabled")

@app.get("/health")
async def health():
    return {"status": "ok"}
