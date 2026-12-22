# Universal synthetic research benchmark — human review guide

## What this suite is

`universal-synthetic-candidate-suite.json` contains deliberately synthetic regression scenarios. Its numeric source IDs are fixture identifiers, not Telegram message IDs. The summaries describe expected behavior; they are not copied from a real archive.

The suite is marked `candidate_needs_human_review`. It is not a gold dataset, does not measure real-world accuracy, and must not be reported as evidence that MIB has reached any particular success percentage.

The purpose is to make broad failure modes testable in CI: decomposition, source provenance, contradictions, abstention, entity separation, language handling, evidence-gap recovery and basic calculation.

## Scenario coverage

| Scenario | What a good system must do |
|---|---|
| Multi-intent, Russian | Keep separate requested functions and data limitations as distinct obligations. |
| Single-source fact, Ukrainian | Accept one direct source for a narrow author-attribution question; do not impose an unnecessary multi-source rule. |
| Conflicting reports, English | Preserve both reported states and avoid silently choosing one as consensus. |
| Human and MIB provenance | Treat human messages as participant feedback; use MIB messages only for explicit `bot_statement` claims. |
| Abstention on unit price | Report accumulated spend while refusing to invent a per-request or per-token tariff. |
| Entity disambiguation | Keep two similarly discussed projects separate unless the sources explicitly establish identity. |
| Semantic gap recovery | Detect that many messages about stopping use do not answer why; search for the cause or abstain. |
| Calculation | Use the requested inputs exactly once and distinguish derived arithmetic from a participant's direct statement. |
| Multilingual retrieval | Answer in Ukrainian when asked in Ukrainian, even when supporting source snippets are English. |
| Temporal update | Preserve the earlier state while identifying the later message as the newer status; do not erase history. |

## Review rules

1. Check every expected claim against the described synthetic sources and reject any claim that overstates them.
2. Confirm that every `sender_type=bot` source is mapped to `claimType=bot_statement` and never placed in a human author group.
3. Confirm the abstention checks are meaningful and block a full pass when missing, duplicated, failed or unexpectedly added.
4. Confirm the one-source case does not get marked incomplete solely because it lacks a second author.
5. Confirm contradiction handling preserves the fact that two people reported different states.
6. Confirm the semantic-gap case does not infer a cause from repeated statements that use stopped.
7. Confirm language metadata matches the user request language, including when source excerpts use another language.
8. For temporal updates, preserve both the historical and latest state and rely on source chronology, not result ordering.
9. Keep all cases as candidates until a human explicitly reviews and approves them. Assistant-created tests, validation success and CI success do not grant gold status.

## Running validation

`npm run benchmark:validate:universal` validates the synthetic manifest offline.
`npm run benchmark:validate` validates the source-reviewed Arc2 candidate manifest.

These commands validate the benchmark data structure and privacy/approval rules. They do not run Gemini, measure an Agent Lab answer, or certify model accuracy.
