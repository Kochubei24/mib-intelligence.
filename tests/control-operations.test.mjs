import test from "node:test";
import assert from "node:assert/strict";
import {
  serializeFailureNotifications,
  serializeHistoryJobs,
  serializeIncomingTasks,
  serializeQueueStatusCounts,
} from "../api/control/operations.js";

test("queue counts include only recognized states and preserve large totals", () => {
  const counts = serializeQueueStatusCounts([
    { status: "processing", count: "4" },
    { status: "failed", count: "2" },
    { status: "unknown-from-db", count: "99" },
    { status: "completed", count: "not-a-count" },
  ], ["processing", "completed", "failed"]);

  assert.deepEqual(counts, {
    total: "6",
    byStatus: { processing: "4", completed: "0", failed: "2" },
  });
});

test("incoming task serialization exposes operational metadata but not raw errors or payloads", () => {
  const rows = serializeIncomingTasks([
    {
      update_id: "9007199254740993",
      chat_id: "-1001234567890",
      community_title: "  Test\u0000 group ",
      status: "delivering",
      attempt_count: 3,
      created_at: "2026-12-20T10:00:00Z",
      updated_at: "2026-12-20T10:01:00Z",
      next_attempt_at: null,
      lease_until: "2026-12-20T10:02:00Z",
      processing_deadline_at: null,
      delivery_deadline_at: "2026-12-20T10:03:00Z",
      completed_at: null,
      has_error: true,
      last_error: "secret response body must not be returned",
      response_parts: ["private payload"],
    },
    { update_id: "bad", chat_id: "-1", status: "processing" },
  ]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].updateId, "9007199254740993");
  assert.equal(rows[0].status, "delivering");
  assert.equal(rows[0].attemptCount, 3);
  assert.equal(rows[0].hasError, true);
  assert.equal(rows[0].communityTitle, "Test group");
  assert.equal("lastError" in rows[0], false);
  assert.equal("responseParts" in rows[0], false);
});

test("history-job serialization limits errors to safe error codes and includes delivery progress", () => {
  const rows = serializeHistoryJobs([{
    job_id: "7ce6e326-98fd-4e75-a4f5-2b6d87c0dacf",
    chat_id: "-1001234567890",
    community_title: "MIB group",
    status: "failed",
    created_at: "2026-12-20T10:00:00Z",
    updated_at: "2026-12-20T10:02:00Z",
    completed_at: null,
    message_count: 450,
    chunk_count: 9,
    workflow_start_attempts: 4,
    workflow_start_next_attempt_at: "2026-12-20T10:03:00Z",
    processing_deadline_at: null,
    delivery_deadline_at: null,
    delivered_parts: "2",
    expected_parts: "3",
    last_delivered_at: "2026-12-20T10:01:00Z",
    error_code: "source_history_changed",
    question: "private question text",
    result_text: "private result text",
  }]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].jobId, "7ce6e326-98fd-4e75-a4f5-2b6d87c0dacf");
  assert.equal(rows[0].deliveredParts, "2");
  assert.equal(rows[0].expectedParts, "3");
  assert.equal(rows[0].errorCode, "source_history_changed");
  assert.equal("question" in rows[0], false);
  assert.equal("resultText" in rows[0], false);
});

test("failure notification serialization never returns raw last_error text", () => {
  const rows = serializeFailureNotifications([{
    job_id: "7ce6e326-98fd-4e75-a4f5-2b6d87c0dacf",
    chat_id: "-1001234567890",
    community_title: "MIB group",
    status: "pending",
    attempts: 2,
    created_at: "2026-12-20T10:00:00Z",
    updated_at: "2026-12-20T10:01:00Z",
    next_attempt_at: "2026-12-20T10:02:00Z",
    claimed_at: null,
    sent_at: null,
    has_error: true,
    last_error: "private Telegram response details",
  }]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "pending");
  assert.equal(rows[0].attempts, 2);
  assert.equal(rows[0].hasError, true);
  assert.equal("lastError" in rows[0], false);
});
