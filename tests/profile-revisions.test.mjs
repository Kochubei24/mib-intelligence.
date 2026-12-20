import test from "node:test";
import assert from "node:assert/strict";
import {
  PROFILE_REVISION_LIMIT,
  appendProfileRevision,
  summarizeProfileChanges,
} from "../src/profile-revisions.js";

test("profile revision summaries identify changed categories without copying raw evidence", () => {
  const previous = {
    interests: [{ text: "Стратегические игры", basis: "observed_behavior", source_message_ids: ["1"] }],
    values: [{ text: "Уважает взаимность", basis: "self_reported", source_message_ids: ["2"] }],
  };
  const next = {
    interests: [{ text: "Шахматы и стратегии", basis: "observed_behavior", source_message_ids: ["1"] }],
    values: [{ text: "Уважает взаимность", basis: "self_reported", source_message_ids: ["2"] }],
    communication_style: [{ text: "Предпочитает подробные разборы", basis: "observed_behavior", source_message_ids: ["3"] }],
  };

  assert.deepEqual(summarizeProfileChanges(previous, next), [
    { category: "interests", added: 1, removed: 1, countBefore: 1, countAfter: 1 },
    { category: "communication_style", added: 1, removed: 0, countBefore: 0, countAfter: 1 },
  ]);
});

test("profile revision append stores a snapshot and prunes history to a bounded limit", async () => {
  const statements = [];
  const tx = {
    prepare(sql) {
      return {
        bind(...values) {
          statements.push({ sql, values });
          return { async run() { return { meta: { changes: 1 } }; } };
        },
      };
    },
  };
  const snapshot = { interests: [{ text: "Шахматы" }], third_party_opinions: [] };

  assert.equal(await appendProfileRevision(tx, {
    chatId: "-100123",
    userId: "123456",
    revision: 4,
    profile: snapshot,
    source: "creator_edit",
    actorTelegramId: "700001",
    note: "Уточнил формулировку",
    summary: [{ category: "interests", action: "edited" }],
    limit: 999,
  }), 4);

  assert.equal(statements.length, 2);
  assert.match(statements[0].sql, /INSERT INTO participant_profile_revisions/);
  assert.deepEqual(statements[0].values.slice(0, 6), [
    "-100123", "123456", 4, JSON.stringify(snapshot), "creator_edit", "700001",
  ]);
  assert.equal(statements[0].values[6], "Уточнил формулировку");
  assert.match(statements[1].sql, /ORDER BY revision DESC LIMIT/);
  assert.equal(statements[1].values[4], PROFILE_REVISION_LIMIT);
});

test("profile revision notes strip control characters and remain bounded", async () => {
  const statements = [];
  const tx = {
    prepare(sql) {
      return {
        bind(...values) {
          statements.push({ sql, values });
          return { async run() { return {}; } };
        },
      };
    },
  };

  await appendProfileRevision(tx, {
    chatId: "-100123",
    userId: "123456",
    revision: 1,
    profile: {},
    source: "baseline",
    note: "Исходная\nредакция",
    summary: [],
    limit: 0,
  });

  assert.equal(statements[0].values[6], "Исходная редакция");
  assert.equal(statements[1].values[4], PROFILE_REVISION_LIMIT);
});
