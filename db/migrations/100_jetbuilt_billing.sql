-- Jetbuilt checkout billing (thread "Bill checkouts to Jetbuilt project items").
-- Price sent on new Jetbuilt project items. Without it Jetbuilt bills the line at 0.
-- GUESS: a sell price separate from unit_cost; confirm whether Jetbuilt's catalog price should be used instead.
ALTER TABLE items ADD COLUMN IF NOT EXISTS unit_price numeric(12,2);
