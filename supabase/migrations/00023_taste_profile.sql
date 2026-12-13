-- Taste profile v1 (Kitchen Answers PRD, 2026-12-01, "Taste profile"; week 3).
--
-- Two tables, both read and written by the AI service:
--   recipe_embeddings  one vector per recipe, for "similar to what you liked"
--   taste_overrides    what the user removed or boosted on "Bubbles thinks you like"
--
-- The vector lives beside `recipes`, not in it: most recipe reads are
-- `select *`, and a 768-float column would ride along on every one of them.
--
-- Additive, idempotent: safe to re-run. Until it is applied the AI service
-- treats both tables as empty and ranks on readable traits alone.

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;

CREATE TABLE IF NOT EXISTS recipe_embeddings (
  recipe_id UUID PRIMARY KEY REFERENCES recipes(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  -- Vectors from different models are not comparable, so each row names its own.
  model TEXT NOT NULL,
  -- Hash of the embedded text: an edited recipe is re-embedded.
  content_hash TEXT NOT NULL,
  embedding extensions.vector(768) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_recipe_embeddings_user ON recipe_embeddings(user_id);

CREATE TABLE IF NOT EXISTS taste_overrides (
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('cuisine', 'style', 'ingredient')),
  key TEXT NOT NULL CHECK (char_length(key) BETWEEN 1 AND 80),
  action TEXT NOT NULL CHECK (action IN ('boost', 'remove')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind, key)
);

-- Own rows only, same shape as recipe_feedback (00021). The AI service uses the
-- service_role key, which bypasses RLS, so it scopes by user_id itself.
ALTER TABLE recipe_embeddings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users manage own recipe embeddings" ON recipe_embeddings;
CREATE POLICY "Users manage own recipe embeddings"
  ON recipe_embeddings FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

ALTER TABLE taste_overrides ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users manage own taste overrides" ON taste_overrides;
CREATE POLICY "Users manage own taste overrides"
  ON taste_overrides FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
