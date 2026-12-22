import test from "node:test";
import assert from "node:assert/strict";
import {
  finalizeCoordinatorCriteriaAudit,
  renderCoordinatorDraft,
} from "../src/coordinator-output.js";

const aspects = [
  { id: "tasks", label: "Задачи", focus: "Что должен делать помощник." },
  { id: "people", label: "Участники", focus: "Кто предложил." },
];
const researchPlan = {
  aspects: [
    { id: "tasks", acceptanceCriteria: ["Найти описанные функции.", "Отделить предложения от реализованных функций."] },
    { id: "people", acceptanceCriteria: ["Установить автора предложения."] },
  ],
};
const evidenceBank = [
  {
    message_id: "101",
    author: "@alice",
    text: "Предложили добавить расчёт шансов выпадения.",
    verified: true,
    text_truncated: false,
  },
  {
    message_id: "102",
    author: "@bob",
    text: "Эта функция пока только обсуждается.",
    verified: true,
    text_truncated: false,
  },
  {
    message_id: "103",
    author: "@carol",
    text: "Я предложила эту идею в начале обсуждения.",
    verified: true,
    text_truncated: false,
  },
];
const evidenceAspectMap = new Map([
  ["101", new Set(["tasks"])],
  ["102", new Set(["tasks"])],
  ["103", new Set(["people"])],
]);

test("structured coordinator output binds claim IDs to verified sources and database authors", () => {
  const response = {
    sections: [
      {
        aspect_id: "tasks",
        claims: [{
          claim_id: "function_1",
          text: "Участники предложили добавить расчёт шансов выпадения.",
          source_ids: ["101"],
          claim_type: "proposal",
          quote_source_id: "101",
          quote: "добавить расчёт шансов выпадения",
        }, {
          claim_id: "implementation_1",
          text: "В обсуждении функция описана только как предложение.",
          source_ids: ["102"],
          claim_type: "fact",
        }],
        criterion_checks: [
          { criterion_index: 0, status: "supported", claim_ids: ["function_1"] },
          { criterion_index: 1, status: "supported", claim_ids: ["implementation_1"] },
        ],
      },
      {
        aspect_id: "people",
        claims: [{
          claim_id: "author_1",
          text: "Карол сообщила, что предложила эту идею.",
          source_ids: ["103"],
          claim_type: "action",
        }],
        criterion_checks: [
          { criterion_index: 0, status: "supported", claim_ids: ["author_1"] },
        ],
      },
    ],
    overall_limitations: [],
  };
  const result = renderCoordinatorDraft({
    responseText: JSON.stringify(response),
    aspects,
    researchPlan,
    evidenceBank,
    evidenceAspectMap,
    coverage: [{ id: "tasks", status: "verified" }, { id: "people", status: "verified" }],
  });

  assert.equal(result.valid, true);
  assert.equal(result.claims.length, 3);
  assert.match(result.text, /ID 101, автор: @alice/u);
  assert.match(result.text, /ID 102, автор: @bob/u);
  assert.match(result.text, /ID 103, автор: @carol/u);
  assert.match(result.text, /«добавить расчёт шансов выпадения»/u);
  assert.deepEqual(result.criteriaAudit.map(item => item.status), ["supported", "supported", "supported"]);
  assert.deepEqual(result.missingSectionIds, []);
});

test("claims with missing, unverified or aspect-mismatched sources are rejected", () => {
  const result = renderCoordinatorDraft({
    responseText: JSON.stringify({
      sections: [{
        aspect_id: "tasks",
        claims: [{
          claim_id: "bad_1",
          text: "Это звучит как подтверждённая функция.",
          source_ids: ["999"],
        }, {
          claim_id: "bad_2",
          text: "Участник предложил другую тему.",
          source_ids: ["103"],
        }, {
          claim_id: "good_1",
          text: "Участники предложили расчёт шансов.",
          source_ids: ["101"],
        }],
        criterion_checks: [],
      }, { aspect_id: "people", claims: [], criterion_checks: [] }],
    }),
    aspects,
    researchPlan,
    evidenceBank,
    evidenceAspectMap,
    coverage: [{ id: "tasks", status: "verified" }, { id: "people", status: "verified" }],
  });

  assert.equal(result.valid, true);
  assert.equal(result.claims.length, 1);
  assert.equal(result.rejectedClaims, 2);
  assert.equal(result.invalidSourceReferenceCount, 2);
  assert.match(result.text, /ID 101, автор: @alice/u);
  assert.doesNotMatch(result.text, /ID 103/u);
});

test("unsupported quotes are omitted and diagnosed without invalidating the supported claim", () => {
  const result = renderCoordinatorDraft({
    responseText: JSON.stringify({
      sections: [{
        aspect_id: "tasks",
        claims: [{
          claim_id: "claim_1",
          text: "Участники предложили рассчитать шансы выпадения.",
          source_ids: ["101"],
          quote_source_id: "101",
          quote: "эту функцию уже внедрили",
        }],
        criterion_checks: [],
      }, { aspect_id: "people", claims: [], criterion_checks: [] }],
    }),
    aspects,
    researchPlan,
    evidenceBank,
    evidenceAspectMap,
    coverage: [{ id: "tasks", status: "verified" }, { id: "people", status: "verified" }],
  });

  assert.equal(result.valid, true);
  assert.equal(result.rejectedQuotes, 1);
  assert.doesNotMatch(result.text, /эту функцию уже внедрили/u);
  assert.match(result.text, /ID 101, автор: @alice/u);
});

test("criterion completion is downgraded when semantic claim review does not support it", () => {
  const result = renderCoordinatorDraft({
    responseText: JSON.stringify({
      sections: [{
        aspect_id: "tasks",
        claims: [{
          claim_id: "claim_1",
          text: "Участники предложили рассчитать шансы выпадения.",
          source_ids: ["101"],
        }],
        criterion_checks: [
          { criterion_index: 0, status: "supported", claim_ids: ["claim_1"] },
          { criterion_index: 1, status: "not_checked", claim_ids: [] },
        ],
      }, { aspect_id: "people", claims: [], criterion_checks: [] }],
    }),
    aspects,
    researchPlan,
    evidenceBank,
    evidenceAspectMap,
    coverage: [{ id: "tasks", status: "verified" }, { id: "people", status: "verified" }],
  });
  const finalized = finalizeCoordinatorCriteriaAudit(result.criteriaAudit, {
    claims: [{ claimId: "C1", verdict: "unsupported" }],
  });

  assert.equal(finalized[0].status, "unsupported");
  assert.equal(finalized[1].status, "not_checked");
});

test("not-found criteria are accepted only when the searched aspect has no matches", () => {
  const result = renderCoordinatorDraft({
    responseText: JSON.stringify({
      sections: [
        {
          aspect_id: "tasks",
          claims: [],
          criterion_checks: [
            { criterion_index: 0, status: "not_found", claim_ids: [] },
            { criterion_index: 1, status: "not_found", claim_ids: [] },
          ],
        },
        {
          aspect_id: "people",
          claims: [],
          criterion_checks: [
            { criterion_index: 0, status: "not_found", claim_ids: [] },
          ],
        },
      ],
    }),
    aspects,
    researchPlan,
    evidenceBank,
    evidenceAspectMap,
    coverage: [{ id: "tasks", status: "no_hits" }, { id: "people", status: "verified" }],
  });

  assert.deepEqual(result.criteriaAudit.map(item => item.status), ["not_found", "not_found", "not_checked"]);
});

test("invalid coordinator prose is rejected instead of being treated as structured claims", () => {
  const result = renderCoordinatorDraft({
    responseText: "### Задачи\nПомощник обсуждался.",
    aspects,
    researchPlan,
    evidenceBank,
    evidenceAspectMap,
  });
  assert.equal(result.valid, false);
  assert.equal(result.error, "coordinator_output_not_valid_json");
});
