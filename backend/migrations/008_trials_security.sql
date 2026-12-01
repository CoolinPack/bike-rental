-- 008_trials_security.sql
-- Trial lifecycle and encrypted tenant bot-token metadata.
ALTER TABLE parks
    ADD COLUMN IF NOT EXISTS trial_days SMALLINT,
    ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS trial_delete_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS trial_auto_delete_cancelled_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS subscription_started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS bot_token_fingerprint TEXT;

CREATE INDEX IF NOT EXISTS idx_parks_bot_token_fingerprint
    ON parks(bot_token_fingerprint)
    WHERE bot_token_fingerprint IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_parks_trial_delete_due
    ON parks(trial_delete_at)
    WHERE trial_delete_at IS NOT NULL
      AND trial_auto_delete_cancelled_at IS NULL;

-- Existing parks are deliberately not converted to trials. Their current
-- subscription_expires_at remains authoritative and no legacy tenant is
-- scheduled for automatic deletion.
