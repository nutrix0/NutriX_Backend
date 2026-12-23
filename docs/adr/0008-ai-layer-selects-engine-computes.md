# ADR 0008: AI layer — the model selects, the engine computes, the validator gates

- Status: accepted
- Date: 2026-12-28

## Context

Phase 6 adds Claude-generated meal and workout plans and prepares the coach chat. The owner
wants no paid calls until testing is done, so the layer must be complete and testable with no
key. Model output can be wrong, invented or unsafe; costs must be bounded per user and per day.

## Decisions

1. **Provider interface.** `AiProvider` (`generateStructured`, `streamChat`) hides the SDK.
   `ClaudeProvider` is used when `ANTHROPIC_API_KEY` is set, `DisabledProvider` otherwise. Tests
   use `ScriptedProvider`. No code outside `src/ai/claude.provider.ts` imports the SDK.
2. **The model picks codes, nothing more.** It sees a catalogue already filtered for the user's
   safety rules, keyed by short codes, and returns a schema-constrained draft. Picks only raise
   item scores in the deterministic planner/builder, so portions, variety and safety come from
   the engine, and the existing validators decide. A wrong or unsafe answer cannot reach a user.
3. **Bounded attempts.** Initial (Haiku 5.5) → one repair with the exact problems → one
   escalation (Sonnet 5.5 with server-side refusal fallback) → standard plan. At most three paid
   calls per job; the user always gets a plan.
4. **Every call is metered**, success or not: Redis spend counter (daily breaker) and the
   `ai_usage` ledger. Quotas are taken before queueing and refunded if no call was made.
5. **Provenance on plans.** `generation` records mode, model, prompt version, attempts, fallback
   reason and pick adherence, so support and evals can tell AI plans from standard ones.
6. **Deterministic safety screen for chat**, in the pure engine: crisis, severe symptoms,
   pregnancy warning signs and eating-disorder behaviours escalate to fixed responses; drug misuse
   is refused. These messages never reach a model.
7. **Consent and privacy.** Generation requires `ai_processing` consent (`403 CONSENT_REQUIRED`,
   same as other consent-gated features). Prompts carry no name, email, id or free-text health
   answers. Screening tag `no_ai_training_plan` forces the standard plan.

## Consequences

- AI can be enabled by setting one environment variable; nothing else changes.
- Plan quality from AI is limited by the catalogue and the engine, by design.
- Prices and model names are configuration; they need checking when models change.
- Live quality is measured only by the opt-in evals (`evals/`), which cost money and have no
  recorded baseline yet.
