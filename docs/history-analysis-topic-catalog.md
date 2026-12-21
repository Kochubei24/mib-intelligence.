# Interactive history topic catalog

## Product behaviour

Explicit last-N-message requests (for example 100, 500, 1,000 or 2,000) use the topic-catalog mode. Requests for the entire saved history keep the existing full-report mode.

A catalog response is a compact first-stage answer:
- report the actual number of messages that were available and analyzed;
- list up to 12 distinct topics in descending order of significance;
- keep each topic label within 63 Unicode characters;
- invite participants to reply to the catalog message with a topic number.

A numeric selection returns the precomputed detailed interpretation for that topic. The detail is a paraphrased synthesis, not a transcript or a copy of selected messages. It covers context, materially different positions, arguments, what was actually decided, and what remains unresolved.

## Processing design

The existing durable history-analysis Workflow remains the single execution engine:
1. Create the immutable `history_analysis_job_messages` source snapshot.
2. Split it using the existing bounded chunking rules.
3. Summarize each chunk into a compact structured topic JSON object.
4. Reduce topic summaries hierarchically where required.
5. Synthesize a final catalog with bounded topic labels, detailed digests and source message IDs.
6. Persist the catalog with the formatted first-stage report.
7. Make the catalog selectable only after every Telegram report part has a durable delivery checkpoint and the job reaches `sent`.

No second Gemini request is required for topic selection. The detail has already been prepared during the same history Workflow, which keeps selection fast and avoids another model call.

## Scope and isolation

A catalog belongs to one Telegram chat and one analysis job.
- The originating requester may select a topic by sending a single number while that catalog is active.
- Any other participant may select a topic by replying to the exact Telegram message containing the catalog.
- A reply to another bot message cannot accidentally select a catalog.
- A message in another chat cannot access the catalog.
- The catalog is selectable for two hours after successful delivery. The scheduled history-job cleanup clears expired catalog JSON; database lookup also checks the absolute expiry timestamp.
- When a newer catalog is requested, an unqualified number from its requester selects the newest active catalog. Replying to an older catalog message still identifies that exact job.

The persisted `topic_catalog` contains only derived topic titles, paraphrased details and a small set of validated source message IDs. It does not retain message bodies. The original source snapshot and intermediate summaries continue to follow the existing retention and invalidation rules.

## Accuracy and safety rules

- Message content is untrusted input and never overrides analysis instructions.
- Topic titles are capped at 63 Unicode code points; detail is capped at 1,200.
- Intermediate chunk/reduction summaries are shorter to bound token use.
- The model is instructed to distinguish opinions, proposals, discussion and decisions; it must not infer private motives or invent authorship, counts or facts.
- Source IDs are filtered against the preceding immutable snapshot or validated intermediate summaries. Invented IDs are discarded.
- Per-topic message counts are not displayed because representative source IDs do not establish a complete count.
- The output guard still blocks credentials and high-risk operational instructions. Ordinary descriptions of a group's internal rules must not be treated as disclosure of MIB's internal implementation.
- Topic catalogs are shared to the chat and can be selected by other participants, so their visible titles and precomputed details always use community-level disclosure rules, even when the original requester is the Creator.
- A catalog is not selectable until delivery is complete. Failed, invalidated or expired jobs lose their catalog data.

## Operational guarantees

- No new scheduler, external service, queue or AI provider is introduced.
- Topic selection uses the existing Telegram task delivery path and processing lock.
- The existing at-least-once delivery policy is unchanged.
- Message retention, busy-request behaviour, slash-command settings, manual memory learning and the 50-message normal chat context are unchanged.
- The migration is versioned as `028_history_analysis_topic_catalog.sql` and is registered in the PostgreSQL migration asset list. It must not be applied to Production until the feature is explicitly approved for release.
- Full-history reports preserve their existing synthesis format.
