ALTER TABLE run_insights DROP COLUMN IF EXISTS input_tokens, DROP COLUMN IF EXISTS cache_read_tokens;
ALTER TABLE run_model_stats DROP COLUMN IF EXISTS input_tokens, DROP COLUMN IF EXISTS cache_read_tokens;
