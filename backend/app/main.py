import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from app.bot.bot import (
    delete_webhook,
    get_bot,
    get_dispatcher,
    shutdown_bot,
    configure_park_bot,
    feed_park_update,
)
from app.bot.reminders import reminder_worker
from app.config import settings
from app.database import close_pool, init_pool
from app.routers import auth as auth_router
from app.routers import client as client_router
from app.routers import map_points as map_points_router
from app.routers import owner as owner_router
from app.routers import super_admin as super_admin_router

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_pool()

    # РџРѕРґРєР»СЋС‡Р°РµРј РѕС‚РґРµР»СЊРЅС‹Рµ Telegram-Р±РѕС‚С‹ РІСЃРµС… РїР°СЂРєРѕРІ, Сѓ РєРѕС‚РѕСЂС‹С… СЃРѕС…СЂР°РЅС‘РЅ С‚РѕРєРµРЅ.
    if settings.use_webhook and settings.webhook_url:
        from app.database import get_pool
        async with get_pool().acquire() as conn:
            park_bots = await conn.fetch(
                "SELECT id, bot_token FROM parks WHERE bot_token IS NOT NULL AND bot_token <> '' AND is_active = TRUE"
            )
        for park in park_bots:
            try:
                await configure_park_bot(int(park["id"]), park["bot_token"], settings.webhook_url)
                logger.info("Tenant bot webhook configured for park %s", park["id"])
            except Exception:
                logger.exception("Failed to configure Telegram bot for park %s", park["id"])

    # РЎС‚Р°СЂС‹Р№ РѕР±С‰РёР№ Р±РѕС‚ РѕСЃС‚Р°РІР»РµРЅ РґР»СЏ РѕР±СЂР°С‚РЅРѕР№ СЃРѕРІРјРµСЃС‚РёРјРѕСЃС‚Рё.
    if not settings.use_webhook:
        try:
            await delete_webhook()
        except Exception:
            logger.exception("Failed to delete legacy webhook")

    # Background jobs: booking reminders and retryable media cleanup.
    from app.services.media_cleanup import media_cleanup_worker
    reminder_task = asyncio.create_task(reminder_worker())
    media_cleanup_task = asyncio.create_task(media_cleanup_worker())

    try:
        yield
    finally:
        reminder_task.cancel()
        media_cleanup_task.cancel()
        for task in (reminder_task, media_cleanup_task):
            try:
                await task
            except asyncio.CancelledError:
                pass
        await shutdown_bot()
        await close_pool()


app = FastAPI(title="Bike Rental API", lifespan=lifespan)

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
        token = await conn.fetchval(
            "SELECT bot_token FROM parks WHERE id = $1 AND is_active = TRUE", park_id
        )
    if not token:
        return {"ok": False, "detail": "Park bot not configured"}
    await feed_park_update(park_id, token, await request.json())
    return {"ok": True}


@app.post("/tg/webhook")
async def tg_webhook_legacy(request: Request):
    """Webhook РѕР±С‰РµРіРѕ РїР»Р°С‚С„РѕСЂРјРµРЅРЅРѕРіРѕ Р±РѕС‚Р° (СЃРѕРІРјРµСЃС‚РёРјРѕСЃС‚СЊ СЃРѕ СЃС‚Р°СЂРѕР№ РєРѕРЅС„РёРіСѓСЂР°С†РёРµР№)."""
    from aiogram.types import Update
    data = await request.json()
    update = Update.model_validate(data, context={"bot": get_bot()})
    await get_dispatcher().feed_update(get_bot(), update)
    return {"ok": True}


@app.get("/health")
async def health():
    return {"status": "ok"}
