-- Migration 0019: daily AI usage counter for Neuron budget guard
-- Tracks number of AI classification calls per day.
-- Used by runCollection() to enforce MAX_AI_CALLS_PER_DAY limit.
CREATE TABLE IF NOT EXISTS daily_ai_usage (
  date TEXT PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0
);
