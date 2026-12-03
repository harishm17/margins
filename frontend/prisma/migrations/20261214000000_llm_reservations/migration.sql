-- A call in flight counts against the daily allowance. The AI service writes a row here, in the same step that checks
-- the allowance, before each billed model call starts (chat, voice, tutor, grading and jobs alike), and removes it when
-- the call's llm_usage_events row is written. Without it the allowance only saw settled spend, so calls started
-- together all passed the check on the last cent.
--
-- amount_usd is an estimate of the call's cost (its input size and max_tokens at the model's prices). A row whose
-- process died stops counting at expires_at; the service deletes rows long past it.
--
-- Account deletion: no foreign key, so a call still running when its account is deleted keeps its reservation until
-- its row is written or it expires. The service stores user_id only for an account that has no spend_key yet (the
-- allowance reads those by user_id); every other row is keyed by spend_key alone, which holds nothing that identifies
-- the person. delete_user_account() (replaced below with the version from 20261208000000_spend_key_and_drill_sets plus
-- one statement) unlinks the rows that carry a user_id, the way it unlinks the ledger's. Expand-contract: the old
-- function and the old AI service keep working against the new table, which they never read or write.

-- CreateTable
CREATE TABLE "llm_reservations" (
    "id" TEXT NOT NULL,
    "user_id" TEXT,
    "spend_key" TEXT,
    "amount_usd" DECIMAL(12,6) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "llm_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "llm_reservations_spend_key_expires_at_idx" ON "llm_reservations"("spend_key", "expires_at");

-- CreateIndex
CREATE INDEX "llm_reservations_user_id_expires_at_idx" ON "llm_reservations"("user_id", "expires_at");

-- CreateIndex
CREATE INDEX "llm_reservations_expires_at_idx" ON "llm_reservations"("expires_at");

-- Delete an account: lock it, write the tombstone, unlink its spend and its reservations, delete it.
CREATE OR REPLACE FUNCTION "delete_user_account"(p_user_id TEXT) RETURNS BOOLEAN AS $$
DECLARE
    v_spend_key TEXT;
BEGIN
    SELECT "spend_key" INTO v_spend_key FROM "users" WHERE "id" = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;
    INSERT INTO "deleted_accounts" ("user_id", "spend_key") VALUES (p_user_id, v_spend_key)
        ON CONFLICT ("user_id") DO UPDATE SET "spend_key" = EXCLUDED."spend_key", "deleted_at" = CURRENT_TIMESTAMP;
    UPDATE "llm_usage_events"
    SET "user_id" = NULL, "project_id" = NULL, "source_id" = '', "spend_key" = COALESCE("spend_key", v_spend_key)
    WHERE "user_id" = p_user_id;
    UPDATE "llm_reservations"
    SET "user_id" = NULL, "spend_key" = COALESCE("spend_key", v_spend_key)
    WHERE "user_id" = p_user_id;
    DELETE FROM "users" WHERE "id" = p_user_id;
    RETURN TRUE;
END;
$$ LANGUAGE plpgsql;
