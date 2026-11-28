
-- 007_map_points.sql
-- Tenant-isolated map locations.

CREATE TABLE IF NOT EXISTS map_points (
    id BIGSERIAL PRIMARY KEY,

    park_id INT NOT NULL
        REFERENCES parks(id) ON DELETE CASCADE,

    name VARCHAR(160) NOT NULL
        CHECK (length(trim(name)) BETWEEN 1 AND 160),

    description TEXT NOT NULL DEFAULT '',
    address VARCHAR(500) NOT NULL DEFAULT '',

    category VARCHAR(40) NOT NULL DEFAULT 'other'
        CHECK (category IN (
            'food',
            'cafe',
            'fuel',
            'parking',
            'bike',
            'beach',
            'attraction',
            'other'
        )),

    latitude DOUBLE PRECISION NOT NULL
        CHECK (latitude BETWEEN -90 AND 90),

    longitude DOUBLE PRECISION NOT NULL
        CHECK (longitude BETWEEN -180 AND 180),

    photos TEXT[] NOT NULL DEFAULT '{}'
        CHECK (cardinality(photos) <= 10),

    is_active BOOLEAN NOT NULL DEFAULT TRUE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE (id, park_id)
);

CREATE INDEX IF NOT EXISTS idx_map_points_park_active
    ON map_points (park_id, is_active);

CREATE INDEX IF NOT EXISTS idx_map_points_park_category
    ON map_points (park_id, category);
