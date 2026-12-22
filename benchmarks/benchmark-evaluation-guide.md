# Reproducible Agent Lab benchmark evaluation

## What the evaluation packet contains

The Agent Lab page has an explicit opt-in control, **«Включить проверенные исходные сообщения в пакет benchmark»**. Select it only for a history research run. After the run, use **«Скопировать пакет benchmark JSON»** to copy the packet locally.

The export contains the exact question and answer, research coverage, citation/claim/semantic diagnostics, and messages that were fully opened and marked verified. Each included source has its message ID, author, `sender_type`, date, text, and mapped aspect IDs.

Search snippets, unverified results and truncated source messages are excluded. The export schema does not add structured Telegram chat-ID or user-ID fields. Because source text and the answer are preserved for quote and author checks, their contents may themselves mention identifiers or other personal information; treat the packet as private chat data. It is returned only to the protected Agent Lab browser after explicit opt-in. It is not stored by this feature or sent to Telegram or a third-party service.

The export packet is tied to the exact question in the benchmark manifest. Use the same question text; the scorer rejects a packet from a different question.

## Score an actual run

Example for one source-reviewed Arc2 case:

```sh
npm run benchmark:score -- benchmarks/arc2-candidate-suite.json arc2-helper-overview /private/path/agent-lab-export.json
```

The command reports global source recall separately from aspect completeness. Global recall checks whether each unique required message was exported as a verified source; aspect completeness additionally requires an explicit review mapping from each benchmark aspect to the runtime aspect(s) that actually investigated it. Unmapped aspects are reported as unmapped, not scored as zero or silently inferred from source overlap. The command also reports author grouping, quote accuracy, sender provenance, citation/claim traceability, semantic-audit status and whether the case can pass the complete accuracy gates. It does not print author names or source texts.

A missing export, incomplete source bank, unsupported answer claim, incorrect author attribution or wrong question cannot be silently treated as success.

## Human review remains a separate gate

Candidate answer claims must be checked against the proposed expected claims, and every declared abstention behavior must be reviewed independently. Generate a local template:

```sh
npm run benchmark:review-template -- benchmarks/arc2-candidate-suite.json arc2-helper-overview /private/path/review.json
```

Edit the file locally:
- For each benchmark aspect, fill `aspectMappings` with the exact runtime aspect ID(s) shown in the export's `coverage` / `taskPlan.aspects`. Compare the labels and focus. Do not infer an aspect mapping only because a message ID appears in both places. Leave `agentAspectIds` empty if the runtime did not separately investigate that expected aspect. One runtime aspect must not be mapped to multiple benchmark aspects.
- For every expected claim, set exactly one verdict: `supported`, `unsupported`, `contradicted` or `uncertain`.
- For a supported claim, list only source IDs allowlisted for that claim in the manifest.
- Set `expectedClaimAudit.complete=true` only after all expected claims have been reviewed.
- For each abstention check, set `passed=true` only when the answer actually followed the required abstention behavior. Then set `abstentionAudit.complete=true`.

Score with the review artifact:

```sh
npm run benchmark:score -- benchmarks/arc2-candidate-suite.json arc2-helper-overview /private/path/agent-lab-export.json /private/path/review.json
```

The expected-claim and abstention verdicts are review inputs, not facts inferred by the scorer. The scorer verifies their IDs, completeness and permitted source links, but cannot establish that a reviewer made a correct semantic judgement.

A case marked `candidate_needs_human_review` cannot pass `fullAccuracyPass`, even when every metric is clean. Only a human-approved case with explicit `humanApproval` metadata in the manifest can receive gold status. Do not change the repository manifest or commit raw exports/review files merely to make a score pass.

## Synthetic suite and limitations

`universal-synthetic-candidate-suite.json` contains synthetic scenario specifications, not real archive messages. Its synthetic source IDs are deliberately not present in Telegram. Those cases are for deterministic schema/regression coverage and must not be run against a real chat as though the IDs referred to actual messages.

The source-reviewed Arc2 candidate suite is the current archive-backed suite. A run can only test it when the selected Agent Lab test chat contains those exact per-chat message IDs and the expected messages are fully accessible. Missing IDs count as missing expected evidence; do not replace them with similar-looking messages.

This workflow does not make background calls, auto-deploy Preview, run Gemini from CI, or claim a universal accuracy percentage. A real evaluation requires a user-triggered Agent Lab run, a private export, and independent human review.
