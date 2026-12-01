from __future__ import annotations

import hashlib
from cryptography.fernet import Fernet, InvalidToken

from app.config import settings


_PREFIX = "enc:v1:"


def _fernet() -> Fernet:
    key = (settings.park_token_encryption_key or "").strip()
    if not key:
        raise RuntimeError(
            "PARK_TOKEN_ENCRYPTION_KEY is required to read or store tenant bot tokens"
        )
    try:
        return Fernet(key.encode("ascii"))
    except Exception as exc:
        raise RuntimeError(
            "PARK_TOKEN_ENCRYPTION_KEY must be a valid Fernet key "
            "(generate with: python -c \"from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())\")"
        ) from exc


def encrypt_park_token(token: str | None) -> str | None:
    if not token:
        return None
    if token.startswith(_PREFIX):
        decrypt_park_token(token)
        return token
    return _PREFIX + _fernet().encrypt(token.encode("utf-8")).decode("ascii")


def decrypt_park_token(value: str | None) -> str | None:
    if not value:
        return None
    if not value.startswith(_PREFIX):
        # Legacy plaintext is accepted only during the one-time migration.
        return value
    try:
        return _fernet().decrypt(value[len(_PREFIX):].encode("ascii")).decode("utf-8")
    except InvalidToken as exc:
        raise RuntimeError(
            "Cannot decrypt a tenant bot token. Check PARK_TOKEN_ENCRYPTION_KEY; "
            "do not rotate this key while encrypted tokens remain in the database."
        ) from exc


def park_token_fingerprint(token: str | None) -> str | None:
    if not token:
        return None
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


async def encrypt_legacy_park_tokens(conn) -> None:
    """Encrypt existing plaintext tokens once and populate stable fingerprints."""
    rows = await conn.fetch(
        "SELECT id, bot_token, bot_token_fingerprint FROM parks WHERE bot_token IS NOT NULL AND bot_token <> ''"
    )
    for row in rows:
        raw = row["bot_token"]
        plain = decrypt_park_token(raw)
        encrypted = encrypt_park_token(plain)
        fingerprint = park_token_fingerprint(plain)
        if encrypted != raw or fingerprint != row["bot_token_fingerprint"]:
            await conn.execute(
                "UPDATE parks SET bot_token = $1, bot_token_fingerprint = $2 WHERE id = $3",
                encrypted, fingerprint, row["id"],
            )


def derive_webhook_secret(park_id: int, token: str) -> str:
    import base64
    import hmac

    key = (settings.park_token_encryption_key or "").strip()
    if not key:
        raise RuntimeError("PARK_TOKEN_ENCRYPTION_KEY is required")
    try:
        raw_key = base64.urlsafe_b64decode(key.encode("ascii"))
    except Exception as exc:
        raise RuntimeError("Invalid PARK_TOKEN_ENCRYPTION_KEY") from exc
    message = f"telegram-webhook:{park_id}:{park_token_fingerprint(token)}".encode()
    return hmac.new(raw_key, message, hashlib.sha256).hexdigest()
