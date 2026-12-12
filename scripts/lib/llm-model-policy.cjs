'use strict';

const OPENROUTER_FREE_PRIMARY_MODEL = 'google/gemma-4-26b-a4b-it:free';
// openai/gpt-oss-20b:free was delisted by OpenRouter — every call returned
// HTTP 404, so the "backup" leg of the free chain had been dead weight for an
// unknown span (observed during the 2026-08-28 newsInsights incident: the
// chain walked primary 429 -> backup 404 -> nothing). Verified against the
// live /models listing and with a real completion on 2026-08-28:
// minimax-m3:free answered 200 with clean instruction-following, and it is a
// different family from the gemma primary, so one vendor's quota exhaustion
// does not take out both free legs at once. (nemotron replied with a
// reasoning preamble — the exact shape stripReasoningPreamble exists to
// scrub — and the glm/gemma-31b candidates were themselves 429 at probe time.)
//
// minimax-m3:free went the same way on 2026-09-24 (#8570), and its replacement
// nemotron-3-super was delisted before the 2026-12-12 scheduled probe. On that
// date nemotron-3.5-lightning was listed with no expiry and had a healthy,
// zero-price NVIDIA endpoint supporting text, tools and reasoning controls.
// It remains NVIDIA, not Google, so the family split holds. The keyless live
// workflow verifies the listing and endpoint every day; its keyed completion
// case remains the final production-shape proof when OPENROUTER_API_KEY is set.
//
// This overrides the 2026-08-15 research decision not to use this model in
// production (docs/research/openrouter-free-model-fallback-2026-08-15.md):
// NVIDIA logs free-endpoint prompts and its API Trial Terms cover trial and
// evaluation use. Accepted for a best-effort outage leg; the addendum in that
// doc records the decision. Text users type (chat-analyst, deduct-situation)
// skips this leg: see USER_TEXT_EXCLUDED_PROVIDERS in server/_shared/llm.ts.
// Keep any new user-text path off it the same way.
//
// tests/openrouter-free-models-live.test.mjs, run daily by
// .github/workflows/openrouter-free-models-live.yml, fails when either free
// leg leaves the listing, is 14 days from its expiration_date, loses its last
// usable endpoint, or (with a key) refuses a real completion.
const OPENROUTER_FREE_BACKUP_MODEL = 'nvidia/nemotron-3.5-lightning:free';
const OPENROUTER_PROVIDER_ROUTING = {
  ignore: ['baidu', 'alibaba', 'deepseek', 'siliconflow', 'streamlake', 'novita'],
  sort: 'throughput',
};

module.exports = {
  OPENROUTER_FREE_BACKUP_MODEL,
  OPENROUTER_FREE_PRIMARY_MODEL,
  OPENROUTER_PROVIDER_ROUTING,
};
