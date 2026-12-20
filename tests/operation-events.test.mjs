import test from "node:test";
import assert from "node:assert/strict";
import { pruneMibOperationEvents } from "../src/operation-events.js";

test("operational journal retention uses bounded age and batch limits", async () => {
  let sql = "";
  let params = [];
  const db = {
    prepare(statement) {
      sql = statement;
      return {
        bind(...values) {
          params = values;
          return {
            async run() { return { meta: { changes: 7 } }; },
          };
        },
      };
    },
  };

  assert.equal(await pruneMibOperationEvents(db, { limit: 50_000, retentionDays: 2 }), 7);
  assert.match(sql, /DELETE FROM mib_operation_events/);
  assert.deepEqual(params, [30, 20_000]);
});

test("operational journal retention defaults to 180 days and 5,000 rows", async () => {
  let params = [];
  const db = {
    prepare() {
      return {
        bind(...values) {
          params = values;
          return { async run() { return { meta: { changes: 0 } }; } };
        },
      };
    },
  };

  assert.equal(await pruneMibOperationEvents(db), 0);
  assert.deepEqual(params, [180, 5000]);
});
