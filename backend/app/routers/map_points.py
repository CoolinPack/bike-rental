
from typing import Literal
import asyncio

import asyncpg
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, ConfigDict, Field

from app.database import get_db
from app.security import UserContext, require_owner, require_client
from app.services import files as files_service


router = APIRouter(tags=["map-points"])


Category = Literal[
    "food",
    "cafe",
    "fuel",
    "parking",
    "bike",
    "beach",
    "attraction",
    "other",
]


class MapPointCreate(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    description: str = Field(default="", max_length=5000)
    address: str = Field(default="", max_length=500)
    category: Category = "other"
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)


class MapPointUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(default=None, min_length=1, max_length=160)
    description: str = Field(default=None, max_length=5000)
    address: str = Field(default=None, max_length=500)
    category: Category = None
    latitude: float = Field(default=None, ge=-90, le=90)
    longitude: float = Field(default=None, ge=-180, le=180)


def _item(row):
    return {
        "id": row["id"],
        "park_id": row["park_id"],
        "name": row["name"],
        "description": row["description"],
        "address": row["address"],
        "category": row["category"],
        "latitude": row["latitude"],
        "longitude": row["longitude"],
        "photos": list(row["photos"] or []),
        "created_at": row["created_at"].isoformat(),
    }


@router.get("/client/map-points")
async def client_map_points(
    ctx: UserContext = Depends(require_client),
    db: asyncpg.Connection = Depends(get_db),
):
    if ctx.park_id is None:
        raise HTTPException(400, "Park is not defined")

    rows = await db.fetch(
        """
        SELECT *
        FROM map_points
        WHERE park_id = $1
          AND is_active = TRUE
        ORDER BY created_at DESC
        """,
        ctx.park_id,
    )

    return [_item(row) for row in rows]


@router.get("/owner/map-points")
async def owner_map_points(
    ctx: UserContext = Depends(require_owner),
    db: asyncpg.Connection = Depends(get_db),
):
    rows = await db.fetch(
        """
        SELECT *
        FROM map_points
        WHERE park_id = $1
        ORDER BY created_at DESC
        """,
        ctx.park_id,
    )

    return [_item(row) for row in rows]


@router.post("/owner/map-points", status_code=201)
async def create_map_point(
    data: MapPointCreate,
    ctx: UserContext = Depends(require_owner),
    db: asyncpg.Connection = Depends(get_db),
):
    name = data.name.strip()

    if not name:
        raise HTTPException(400, "Name cannot be empty")

    row = await db.fetchrow(
        """
        INSERT INTO map_points (
            park_id,
            name,
            description,
            address,
            category,
            latitude,
            longitude
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING *
        """,
        ctx.park_id,
        name,
        data.description,
        data.address,
        data.category,
        data.latitude,
        data.longitude,
    )

    return _item(row)


@router.patch("/owner/map-points/{point_id}")
async def update_map_point(
    point_id: int,
    data: MapPointUpdate,
    ctx: UserContext = Depends(require_owner),
    db: asyncpg.Connection = Depends(get_db),
):
    values = data.model_dump(exclude_unset=True)

    if not values:
        raise HTTPException(400, "No fields to update")

    if "name" in values:
        values["name"] = values["name"].strip()

        if not values["name"]:
            raise HTTPException(400, "Name cannot be empty")

    allowed = {
        "name",
        "description",
        "address",
        "category",
        "latitude",
        "longitude",
    }

    assignments = []
    params = [point_id, ctx.park_id]

    for key, value in values.items():
        if key not in allowed:
            continue

        params.append(value)
        assignments.append(f"{key} = ${len(params)}")

    assignments.append("updated_at = NOW()")

    row = await db.fetchrow(
        f"""
        UPDATE map_points
        SET {", ".join(assignments)}
        WHERE id = $1
          AND park_id = $2
          AND is_active = TRUE
        RETURNING *
        """,
        *params,
    )

    if not row:
        raise HTTPException(404, "Map point not found")

    return _item(row)


@router.post("/owner/map-points/{point_id}/photos")
async def upload_map_photo(
    point_id: int,
    file: UploadFile = File(...),
    ctx: UserContext = Depends(require_owner),
    db: asyncpg.Connection = Depends(get_db),
):
    photo_url = None

    try:
        count = await db.fetchval(
            """
            SELECT cardinality(photos)
            FROM map_points
            WHERE id = $1
              AND park_id = $2
              AND is_active = TRUE
            """,
            point_id,
            ctx.park_id,
        )

        if count is None:
            raise HTTPException(404, "Map point not found")

        if count >= 10:
            raise HTTPException(
                400,
                "Maximum 10 photos per point",
            )

        try:
            photo_url = await files_service.save_upload(
                file,
                "image",
                ctx.park_id,
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

        row = await db.fetchrow(
            """
            UPDATE map_points
            SET photos = array_append(photos, $3),
                updated_at = NOW()
            WHERE id = $1
              AND park_id = $2
              AND is_active = TRUE
              AND cardinality(photos) < 10
            RETURNING *
            """,
            point_id,
            ctx.park_id,
            photo_url,
        )

        if not row:
            raise HTTPException(
                400,
                "Maximum 10 photos per point",
            )

        return _item(row)

    except Exception:
        if photo_url is not None:
            attached = await db.fetchval(
                """
                SELECT $3 = ANY(photos)
                FROM map_points
                WHERE id = $1
                  AND park_id = $2
                """,
                point_id,
                ctx.park_id,
                photo_url,
            )

            if not attached:
                await asyncio.to_thread(
                    files_service.delete_upload,
                    photo_url,
                )

        raise

    finally:
        await file.close()


@router.delete("/owner/map-points/{point_id}")
async def delete_map_point(
    point_id: int,
    ctx: UserContext = Depends(require_owner),
    db: asyncpg.Connection = Depends(get_db),
):
    result = await db.execute(
        """
        UPDATE map_points
        SET is_active = FALSE,
            updated_at = NOW()
        WHERE id = $1
          AND park_id = $2
          AND is_active = TRUE
        """,
        point_id,
        ctx.park_id,
    )

    if result == "UPDATE 0":
        raise HTTPException(404, "Map point not found")

    return {"ok": True}
