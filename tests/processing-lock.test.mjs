import test from "node:test";
import assert from "node:assert/strict";
import {
  acquireProcessingLock, adoptHistoryJobProcessingLock,
  claimHistoryJobProcessingLock, extendHistoryJobProcessingLockForRetry, hasActiveHistoryJobProcessingLock,
  hasCurrentHistoryJobExecutionIdentity,
  PROCESSING_LOCK_TTL_MS, releaseProcessingLock,
  renewHistoryJobProcessingLock, renewProcessingLock,
} from "../src/processing-lock.js";

function createDb() {
  let lock = null;
  let jobToken = "workflow-owner";
  let jobGeneration = 1;
  let pendingTaskId = null;
  let pendingFailureNotification = false;
  let expiredTaskCleanupCalls = 0;
  let jobStatus = 'queued';
  let jobProcessingDeadline = new Date(Date.now() + 60_000).toISOString();
  let jobDeliveryDeadline = new Date(Date.now() + 60_000).toISOString();
  const db = {
    transaction: callback => callback(db),
    prepare(sql) {
      const execute = async (...args) => {
        if (sql.includes("WITH expired AS MATERIALIZED") && sql.includes("mib_telegram_update_tasks")) {
          expiredTaskCleanupCalls++;
          return { results: [] };
        }
        if (sql.includes("SELECT update_id FROM mib_telegram_update_tasks")) {
          const allowedId = args[0];
          return pendingTaskId != null && (allowedId == null || Number(allowedId) !== pendingTaskId)
            ? { update_id: pendingTaskId } : null;
        }
        if (sql.includes("SELECT n.job_id FROM history_analysis_job_notifications")) {
          return pendingFailureNotification ? { job_id: "failed-job" } : null;
        }
        if (sql.includes("UPDATE mib_telegram_update_tasks SET status = 'failed'")) {
          return { meta: { changes: 0 } };
        }
        if (sql.includes("INSERT INTO mib_processing_lock")) {
          const [token, leaseUntil, now] = args;
          if (!lock || lock.leaseUntil <= now) {
            lock = { token, leaseUntil };
            return sql.includes("RETURNING token") ? { token } : { meta: { changes: 1 } };
          }
          return sql.includes("RETURNING token") ? null : { meta: { changes: 0 } };
        }
        if (sql.includes("SELECT processing_lock_token, execution_generation, status, processing_deadline_at, delivery_deadline_at FROM history_analysis_jobs")) {
          const processingExpired = ["queued", "running"].includes(jobStatus) && Date.parse(jobProcessingDeadline) <= Date.now();
          const deliveryExpired = ["completed", "sending"].includes(jobStatus) && Date.parse(jobDeliveryDeadline) <= Date.now();
          if (!["queued", "running", "completed", "sending"].includes(jobStatus) || processingExpired || deliveryExpired) return null;
          return { processing_lock_token: jobToken, execution_generation: jobGeneration, status: jobStatus, processing_deadline_at: jobProcessingDeadline, delivery_deadline_at: jobDeliveryDeadline };
        }
        if (sql.includes("SELECT processing_lock_token, execution_generation FROM history_analysis_jobs")) {
          return { processing_lock_token: jobToken, execution_generation: jobGeneration };
        }
        if (sql.includes("SELECT execution_generation, processing_lock_token, status, processing_deadline_at, delivery_deadline_at FROM history_analysis_jobs")) {
          return { execution_generation: jobGeneration, processing_lock_token: jobToken, status: jobStatus, processing_deadline_at: jobProcessingDeadline, delivery_deadline_at: jobDeliveryDeadline };
        }
        if (sql.includes("SELECT execution_generation, processing_lock_token FROM history_analysis_jobs")) {
          return { execution_generation: jobGeneration, processing_lock_token: jobToken };
        }
        if (sql.includes("SELECT job.id FROM history_analysis_jobs AS job LEFT JOIN mib_processing_lock AS lock")) {
          const [jobId, token, generation, lockToken] = args;
          return jobToken === token && jobGeneration === generation &&
            (!lock || lock.token === lockToken) ? { id: jobId } : null;
        }
        if (sql.includes("SELECT lock.token FROM mib_processing_lock")) {
          const [jobId, token, expectedToken, generation] = args;
          const deadline = ["queued", "running"].includes(jobStatus)
            ? Date.parse(jobProcessingDeadline)
            : ["completed", "sending"].includes(jobStatus) ? Date.parse(jobDeliveryDeadline) : 0;
          return lock?.token === token && jobToken === expectedToken &&
            jobGeneration === generation && deadline > Date.now() && lock.leaseUntil > Date.now()
            ? { token: lock.token } : null;
        }
        if (sql.includes("UPDATE mib_processing_lock AS lock")) {
          const [leaseUntil, token, _jobId, expectedToken, generation, now] = args;
          const deadline = ["queued", "running"].includes(jobStatus)
            ? Date.parse(jobProcessingDeadline)
            : ["completed", "sending"].includes(jobStatus) ? Date.parse(jobDeliveryDeadline) : 0;
          if (lock && lock.token === token && jobToken === expectedToken &&
              jobGeneration === generation && deadline > now && lock.leaseUntil > now) {
            lock.leaseUntil = Math.min(leaseUntil, deadline);
            return { token };
          }
          return null;
        }
        if (sql.includes("UPDATE mib_processing_lock SET lease_until")) {
          const [leaseUntil, token, now] = args;
          const deadline = ["queued", "running"].includes(jobStatus)
            ? Date.parse(jobProcessingDeadline)
            : ["completed", "sending"].includes(jobStatus) ? Date.parse(jobDeliveryDeadline) : 0;
          if (lock && lock.token === token && deadline > now && lock.leaseUntil > now) {
            lock.leaseUntil = Math.min(leaseUntil, deadline);
            return { token };
          }
          return null;
        }
        if (sql.includes("UPDATE history_analysis_jobs SET processing_lock_token")) {
          const [token, generation, _jobId, expectedGeneration] = args;
          if (lock?.token !== token || jobGeneration !== expectedGeneration) return null;
          jobToken = token;
          jobGeneration = generation;
          return { id: "job-1" };
        }
        if (sql.includes("DELETE FROM mib_processing_lock")) {
          const [token] = args;
          if (lock?.token === token) {
            lock = null;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        return { meta: { changes: 0 } };
      };
      return {
        run: () => execute(),
        first: () => execute(),
        all: async () => execute(),
        bind: (...args) => ({
          run: () => execute(...args),
          first: () => execute(...args),
          all: async () => execute(...args),
        }),
      };
    },
    getLock: () => lock,
    setJobIdentity: (token, generation = 1) => { jobToken = token; jobGeneration = generation; },
    setPendingTask: id => { pendingTaskId = id; },
    setPendingFailureNotification: value => { pendingFailureNotification = Boolean(value); },
    getExpiredTaskCleanupCalls: () => expiredTaskCleanupCalls,
    setJobDeadlines: ({ status = jobStatus, processing = jobProcessingDeadline, delivery = jobDeliveryDeadline } = {}) => { jobStatus = status; jobProcessingDeadline = processing; jobDeliveryDeadline = delivery; },
    expireLock: () => { if (lock) lock.leaseUntil = Date.now() - 1; },
  };
  return db;
}

test("only one addressed message can hold the global MIB processing lock", async () => {
  const db = createDb();
  assert.equal(await acquireProcessingLock(db, "first", 1_000), "first");
  assert.equal(await acquireProcessingLock(db, "second", 1_001), null);
  assert.equal(db.getLock().token, "first");
});

test("pending Telegram replies reserve the global slot until delivery recovery", async () => {
  const db = createDb();
  db.setPendingTask(9001);
  assert.equal(await acquireProcessingLock(db, "unrelated-request", 1_000), null);
  const duplicate = await acquireProcessingLock(db, "same-update-retry", 1_001, { allowPendingUpdateId: 9001 });
  assert.equal(duplicate, "same-update-retry");
  await releaseProcessingLock(db, duplicate);
  assert.equal(await acquireProcessingLock(db, "recovery-worker", 1_002, { allowPendingTelegramTasks: true }), "recovery-worker");
});

test("pending failure notices do not reserve the global conversational processing slot", async () => {
  const db = createDb();
  db.setPendingFailureNotification(true);
  const request = await acquireProcessingLock(db, "unrelated-request", 1_000);
  assert.equal(request, "unrelated-request");
  await releaseProcessingLock(db, request);
});

test("an expired synchronous lease can be recovered and stale release cannot clear its successor", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "old", 1_000);
  await acquireProcessingLock(db, "new", 1_801_001);
  await releaseProcessingLock(db, "old");
  assert.equal(db.getLock().token, "new");
});

test("history recovery uses shared expired-task cleanup before claiming its global slot", async () => {
  const db = createDb();
  const now = Date.now();
  const claimed = await claimHistoryJobProcessingLock(db, "job-1", now);
  assert.equal(claimed?.token, db.getLock().token);
  assert.equal(db.getExpiredTaskCleanupCalls(), 1);
});

test("history recovery refuses to claim a job after its absolute processing deadline", async () => {
  const db = createDb();
  const now = Date.now();
  db.setJobDeadlines({ status: "running", processing: new Date(now - 1_000).toISOString() });
  const claimed = await claimHistoryJobProcessingLock(db, "job-1", now);
  assert.equal(claimed, null);
  assert.equal(db.getLock(), null);
});

test("a recovered Workflow lock is capped at its absolute processing deadline", async () => {
  const db = createDb();
  const now = Date.now();
  const deadline = new Date(now + 5_000).toISOString();
  db.setJobDeadlines({ status: "running", processing: deadline });
  const claimed = await claimHistoryJobProcessingLock(db, "job-1", now);
  assert.ok(claimed?.token);
  assert.equal(db.getLock().leaseUntil, Date.parse(deadline));
  assert.equal(await hasActiveHistoryJobProcessingLock(db, "job-1", claimed.token, claimed.generation), true);
  db.setJobDeadlines({ status: "running", processing: new Date(now - 1).toISOString() });
  assert.equal(await hasActiveHistoryJobProcessingLock(db, "job-1", claimed.token, claimed.generation), false);
});

test("a history Workflow renews only with its immutable token and generation", async () => {
  const db = createDb();
  const now = Date.now();
  const deadline = new Date(now + 60_000).toISOString();
  db.setJobDeadlines({ status: "queued", processing: deadline });
  await acquireProcessingLock(db, "workflow-owner", now);
  db.setJobIdentity("workflow-owner", 3);
  assert.equal(await renewHistoryJobProcessingLock(db, "job-1", "workflow-owner", 3, now + 1), "workflow-owner");
  assert.equal(db.getLock().leaseUntil, Date.parse(deadline));
  await assert.rejects(
    renewHistoryJobProcessingLock(db, "job-1", "workflow-owner", 2, now + 2),
    /no longer owns the global MIB processing lock/,
  );
});

test("an expired current generation may terminalize, but cannot override a successor", async () => {
  const db = createDb();
  const now = Date.now();
  await acquireProcessingLock(db, "old-owner", now);
  db.setJobIdentity("old-owner", 4);
  db.expireLock();
  assert.equal(await hasCurrentHistoryJobExecutionIdentity(db, "job-1", "old-owner", 4), true);

  await acquireProcessingLock(db, "new-owner", now + PROCESSING_LOCK_TTL_MS + 1);
  assert.equal(await hasCurrentHistoryJobExecutionIdentity(db, "job-1", "old-owner", 4), false);

  db.setJobIdentity("new-owner", 5);
  assert.equal(await hasCurrentHistoryJobExecutionIdentity(db, "job-1", "new-owner", 5), true);
});

test("a history Workflow cannot resurrect an expired lease", async () => {
  const db = createDb();
  const now = Date.now();
  await acquireProcessingLock(db, "expired-workflow", now);
  db.setJobIdentity("expired-workflow", 1);
  db.expireLock();
  const expiredLease = db.getLock().leaseUntil;
  await assert.rejects(
    renewHistoryJobProcessingLock(db, "job-1", "expired-workflow", 1, now + PROCESSING_LOCK_TTL_MS + 1),
    /no longer owns the global MIB processing lock/,
  );
  assert.equal(db.getLock().leaseUntil, expiredLease);
});

test("a history Workflow retry extension is fenced by token and generation", async () => {
  const db = createDb();
  const now = Date.now();
  await acquireProcessingLock(db, "workflow-owner", now);
  db.setJobIdentity("workflow-owner", 4);
  const delay = 60 * 60 * 1000;
  const deliveryDeadline = new Date(now + 70 * 60 * 1000).toISOString();
  db.setJobDeadlines({ status: "sending", delivery: deliveryDeadline });
  assert.equal(await extendHistoryJobProcessingLockForRetry(db, "job-1", "workflow-owner", 4, delay, now + 1), "workflow-owner");
  assert.equal(db.getLock().leaseUntil, Math.min(now + 1 + delay + PROCESSING_LOCK_TTL_MS, Date.parse(deliveryDeadline)));
  await assert.rejects(
    extendHistoryJobProcessingLockForRetry(db, "job-1", "workflow-owner", 3, 60_000, now + 2),
    /no longer owns the global MIB processing lock/,
  );
});

test("a synchronous webhook cannot renew a newer owner's lease", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "old-owner", 1_000);
  assert.equal(await renewProcessingLock(db, "old-owner", 1_801_001), false);
  await acquireProcessingLock(db, "new-owner", 1_801_002);
  assert.equal(await renewProcessingLock(db, "old-owner", 1_801_003), false);
  assert.equal(db.getLock().token, "new-owner");
});

test("a duplicate history job transfers ownership by incrementing its generation", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "new-owner", Date.now());
  db.setJobIdentity("old-owner", 7);
  const adopted = await adoptHistoryJobProcessingLock(db, "job-1", "new-owner", Date.now() + 1);
  assert.deepEqual(adopted, { token: "new-owner", generation: 8, adopted: true });
  assert.equal(await hasActiveHistoryJobProcessingLock(db, "job-1", "old-owner", 7), false);
  assert.equal(await hasActiveHistoryJobProcessingLock(db, "job-1", "new-owner", 8), true);
});

test("an expired duplicate owner cannot be adopted", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "expired-owner", 1_000);
  db.expireLock();
  assert.equal(await adoptHistoryJobProcessingLock(db, "job-1", "expired-owner", Date.now()), null);
});
