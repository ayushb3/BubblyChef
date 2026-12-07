-- Post-cook feedback (Kitchen Answers PRD, 2026-12-01): thumbs up or down and
-- "would make again" for a recipe or a meal, asked right after cooking. The
-- AI service writes rows through POST /v1/feedback; week 3's taste profile
-- reads them.
--
-- Numbered 00021; the guest-settings migration (PR #917) was later renumbered to 00022 because this one was applied first.
--
-- Insert-only history: one row per answer, so cooking a dish twice keeps both
-- answers. Exactly one of recipe_id / meal_id, and at least one signal.
--
-- Additive, idempotent: safe to re-run. Not applied by the agent that wrote
-- it — the orchestrator applies this via `supabase db push --linked`.

CREATE TABLE IF NOT EXISTS recipe_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  -- CASCADE, not SET NULL: a row must always name its target (the check below).
  recipe_id UUID REFERENCES recipes(id) ON DELETE CASCADE,
  meal_id UUID REFERENCES meals(id) ON DELETE CASCADE,
  thumb TEXT CHECK (thumb IN ('up', 'down')),
  would_make_again BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_recipe_feedback_one_target CHECK (num_nonnulls(recipe_id, meal_id) = 1),
  CONSTRAINT ck_recipe_feedback_has_signal CHECK (thumb IS NOT NULL OR would_make_again IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_recipe_feedback_user ON recipe_feedback(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_recipe_feedback_recipe ON recipe_feedback(recipe_id)
  WHERE recipe_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_recipe_feedback_meal ON recipe_feedback(meal_id)
  WHERE meal_id IS NOT NULL;

ALTER TABLE recipe_feedback ENABLE ROW LEVEL SECURITY;

-- Own rows only — same shape as recipes (00002_rls_policies.sql) and meals
-- (00013_meals.sql). The AI microservice uses the service_role key, which
-- bypasses RLS, so it scopes by user_id and checks target ownership itself.
DROP POLICY IF EXISTS "Users manage own recipe feedback" ON recipe_feedback;
CREATE POLICY "Users manage own recipe feedback"
  ON recipe_feedback FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
