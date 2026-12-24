-- Keep the "couldn't check your saved allergies / diet" warning on a recipe after it
-- is saved (issue #976). A meal's dishes are recipes rows, so saved meals keep it too.
--
-- Additive: two new columns with a constant default, no backfill. A recipe saved before
-- this reads false, which means "no warning recorded", not "was checked". Idempotent:
-- safe to re-run. RLS on recipes (00002) already covers them.

ALTER TABLE recipes
  ADD COLUMN IF NOT EXISTS allergies_unchecked BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS diet_unchecked BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN recipes.allergies_unchecked IS
  'The saved allergies could not be read when this recipe was made. Cleared only by a refine that read them.';
COMMENT ON COLUMN recipes.diet_unchecked IS
  'The saved diet could not be read when this recipe was made. Cleared only by a refine that read it.';
