# Arc2 benchmark — assistant source-review guide

**Suite:** `arc2-six-case-candidate-suite-2026-12`  
**Review state:** assistant source review completed; human approval pending.  
**Important:** this guide is a proposed answer key, not a gold-labelled benchmark. The source archive and author-group mapping were rechecked, but only a human reviewer can approve the expected answers.

## 1. Archero 2 assistant overview

**Question:** Which assistant was introduced, how could people address it, and which commands were listed?

**Proposed expected answer:**
- The announcement describes an assistant for Archero 2.
- Users could ask by addressing it as «Советник, ...», mentioning `@archero_helper_bot`, or replying to one of its messages.
- A later clarification says users do not need to tag it every time and can simply address it as «Советник».
- The announcement lists `/summary`, `/stats`, `/me`, `/fix`, and `/help`.
- Another participant suggests making «Советник» the displayed name. This is only a suggestion; the messages do not establish that a rename was completed. Treat this as a separate naming-suggestion aspect, not as evidence that the bot was renamed.

**Evidence:** 44885, 47554, 47556.  
**Review caution:** keep the original announcement distinct from the later naming suggestion.

## 2. Drop-chance calculator and casual clone idea

**Question:** What additional Archero 2 tools were suggested, and what data limitations were mentioned?

**Proposed expected answer:**
- One participant asks whether a program could be built to estimate drop chances.
- In response, another participant says the relevant statistics are not known to them and that the outcome seems random, while allowing that information might exist.
- A third participant says they had wanted to inspect the APK for chances, stats, and other data, but found the data hidden; they mention that the game is made in Unity.
- The same participant who asked about the calculator separately floats the idea of making an Archero duplicate, explicitly «чисто фор фан».
- The clone remark is a casual idea, not an agreed project or development commitment.

**Evidence:** 47044, 47046, 47051, 47055.  
**Review caution:** a participant's report that data was hidden is not proof that extraction is impossible. Keep the calculator and clone idea separate.

## 3. API payment discussion and reported spend

**Question:** Which payment routes were mentioned, how much had already been spent, and was that an API unit price?

**Proposed expected answer:**
- One participant asks who will pay for API tokens.
- In a separate exchange about how much the bot had already consumed, the answer is «центов» and then `0.56$`.
- A participant says API payment would require a foreign card because of sanctions and limited local payment routes, and then mentions a crypto card as a possible help.
- The `0.56 USD` is reported accumulated spend at that point; it is not described as a per-token or per-request tariff.
- The payment-route statements are participant claims from that conversation, not independently verified statements about current payment availability.

**Evidence:** 47047, 47529, 47531, 47534, 47551, 47552.  
**Review caution:** never convert the reported spend into a unit price. Do not present one participant's payment comments as current universal payment guidance.

## 4. Archero assistant scope, corrections, and token use

**Question:** What usage limits and correction guidance were stated for the Archero assistant?

**Proposed expected answer:**
- One participant says the assistant should only answer about the game and that its knowledge is limited to the game.
- The same participant says incorrect answers can be corrected through `/fix`.
- A follow-up warning says unnecessary bot requests waste tokens.
- These are participant-provided usage instructions; the archive does not independently prove that the runtime technically enforces the stated scope.

**Evidence:** 47524, 47525.  
**Review caution:** this scenario is deliberately separated from the later MIB testing discussion (47604–47616). Do not assume every bot mentioned in the chat is the same system.

## 5. MIB testing discussion, status, and feedback

**Question:** What testing arrangement was proposed for MIB, what was said about its status, and what feedback appeared?

**Proposed expected answer:**
- A participant asks for a separate Telegram discussion topic titled «Проверка бота» to test MIB without cluttering the main chat.
- Another participant asks how to check the bot's realism and functionality.
- The participant organizing the test says MIB is offline while being worked on.
- One participant gives negative feedback, saying it «выдумывает дичь».
- That last remark is one person's feedback, not evidence of group consensus or a measured failure rate.

**Evidence:** 47604, 47611, 47614, 47616.  
**Unresolved context:** messages 47611 and 47616 reply to message 47605, which is absent from the extracted archive. The precise output being discussed cannot be inspected; avoid inferring what feature or answer prompted the feedback.  
**Review caution:** «ветка» in message 47604 means a Telegram discussion topic/thread, not a Git branch. Do not merge this scenario with the Archero-helper scope discussion without explicit evidence that both refer to the same bot.

## 6. Historical provider statement and separate usage remarks

**Question:** What model was attributed to the bot in the spend discussion, and what separate remarks were made about balance and usage?

**Proposed expected answer:**
- Message 47637 directly replies to message 47534, which reports `0.56$` already consumed; in that reply, a participant says the bot works on DeepSeek.
- In another reply chain, a participant explains that money was loaded onto a balance and the AI consumes it according to the number of requests.
- The same participant informally says «этот китаец» does not consume much and handles the work approximately adequately.
- The balance explanation refers to message 47639, which is absent from the extracted archive. Therefore, it cannot safely be linked to the DeepSeek statement or confidently identified as the same bot deployment.
- The historical DeepSeek statement must not be transferred to the current Gemini-only MIB configuration.

**Evidence:** 47534, 47637, 47641, 47642, 47643.  
**Unresolved context:** parent message 47639 is missing.  
**Review caution:** retain the uncertainty about whether the balance remarks refer to the same bot. Treat «этот китаец» as informal participant wording, not verified model identity.

---

## Human approval checklist

Before changing any case to a gold label, a reviewer should confirm:

1. The six scenarios are correctly separated and do not merge the Archero helper, the MIB testing thread, and historical provider/usage remarks without evidence.
2. The proposed answer for each question includes all material claims and preserves the listed caveats.
3. The `0.56 USD` figure is accumulated spend, not a token or request price.
4. Missing parent messages 47605 and 47639 remain explicit evidence gaps.
5. The distinction between one participant's opinion and group consensus is preserved.
6. No usernames, Telegram user IDs, chat IDs, or raw message text are added to the benchmark manifest.

**Current benchmark state remains `candidate_needs_human_review`.** Assistant source review does not grant gold status.

### Machine validation

Run `npm run benchmark:validate` to validate the manifest offline. The normal `npm test` command runs this check automatically. It validates structure, evidence/author-group relationships, source-ID allowlists enforced by tests, privacy flags, and approval consistency. It does not call Gemini, execute a research run, or claim model accuracy.

### Recording human approval

A reviewer may approve cases individually. For each approved case, set:

```json
{
  "reviewStatus": "gold",
  "humanApproval": {
    "approved": true,
    "approvalMethod": "explicit_user_approval",
    "reviewedAt": "2026-12-22T13:00:00Z"
  }
}
```

Do not store a reviewer username or Telegram identity. A case without this explicit approval metadata must remain `candidate_needs_human_review`. The suite itself remains `candidate_needs_human_review` while any case is still a candidate; change the suite status to `gold` only after every case has been approved.

At scoring time, every expected candidate claim must receive exactly one verdict in `expectedClaimAudit.claims`. A supported verdict must cite one or more `sourceIds` already allowed for that expected claim. Missing, duplicate, unexpected, unsupported, contradicted, uncertain, or incorrectly sourced claims prevent a full accuracy pass.
