import test from "node:test";
import assert from "node:assert/strict";
import { acquireProcessingLock, adoptHistoryJobProcessingLock, extendHistoryJobProcessingLockForRetry, hasActiveHistoryJobProcessingLock, PROCESSING_LOCK_TTL_MS, releaseProcessingLock, renewHistoryJobProcessingLock, renewProcessingLock } from "../src/processing-lock.js";

function createDb() {
  let lock = null;
  let jobToken = null;
  let adoptedJobToken = null;
  let pendingTaskId = null;
  let pendingFailureNotification = false;
  const db = {
    transaction: callback => callback(db),
    prepare(sql) {
      const execute = async (...args) => {
        if (sql.includes("SELECT update_id FROM mib_telegram_update_tasks")) {
          const allowedId = args[0];
          return pendingTaskId != null && (allowedId == null || Number(allowedId) !== pendingTaskId)
            ? { update_id: pendingTaskId }
            : null;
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
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ?") && sql.includes("EXTRACT(EPOCH FROM NOW())")) {
          const [token] = args;
          return lock && lock.token === token && lock.leaseUntil > Date.now() ? { token } : null;
        }
        if (sql.includes("UPDATE mib_processing_lock SET lease_until")) {
          const [leaseUntil, token, now] = args;
          if (lock && lock.token === token && lock.leaseUntil > now) {
            lock.leaseUntil = leaseUntil;
            return { token };
          }
          return null;
        }
        if (sql.includes("UPDATE history_analysis_jobs SET processing_lock_token")) {
          const [token, jobId] = args;
          if (lock?.token !== token) return null;
          adoptedJobToken = { token, jobId };
          return { id: jobId };
        }
        if (sql.includes("UPDATE mib_processing_lock AS lock")) {
          const [leaseUntil, _jobId, now] = args;
          if (lock && lock.token === jobToken && lock.leaseUntil > now) {
            lock.leaseUntil = leaseUntil;
            return { token: lock.token };
          }
          return null;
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
        bind: (...args) => ({ run: () => execute(...args), first: () => execute(...args) }),
      };
    },
    getLock: () => lock,
    setJobToken: token => { jobToken = token; },
    getAdoptedJobToken: () => adoptedJobToken,
    setPendingTask: id => { pendingTaskId = id; },
    setPendingFailureNotification: value => { pendingFailureNotification = Boolean(value); },
    expireLock: () => { if (lock) lock.leaseUntil = Date.now() - 1; },
  };
  return db;
}

test("only one addressed message can hold the global MIB processing lock", async () => {
  const db = createDb();
  const first = await acquireProcessingLock(db, "first", 1_000);
  const second = await acquireProcessingLock(db, "second", 1_001);

  assert.equal(first, "first");
  assert.equal(second, null);
  assert.equal(db.getLock().token, "first");
});

test("pending Telegram replies reserve the global slot until delivery recovery", async () => {
  const db = createDb();
  db.setPendingTask(9001);

  assert.equal(await acquireProcessingLock(db, "unrelated-request", 1_000), null);
  const duplicateUpdate = await acquireProcessingLock(
    db, "same-update-retry", 1_001, { allowPendingUpdateId: 9001 },
  );
  assert.equal(duplicateUpdate, "same-update-retry");
  await releaseProcessingLock(db, duplicateUpdate);

  const recovery = await acquireProcessingLock(
    db, "recovery-worker", 1_002, { allowPendingTelegramTasks: true },
  );
  assert.equal(recovery, "recovery-worker");
});

test("pending history failure notices reserve the global slot until delivered", async () => {
  const db = createDb();
  db.setPendingFailureNotification(true);

  assert.equal(await acquireProcessingLock(db, "unrelated-request", 1_000), null);

  const notificationWorker = await acquireProcessingLock(
    db, "notification-worker", 1_001,
    { allowPendingHistoryFailureNotifications: true },
  );
  assert.equal(notificationWorker, "notification-worker");
  await releaseProcessingLock(db, notificationWorker);

  db.setPendingFailureNotification(false);
  const nextRequest = await acquireProcessingLock(db, "next-request", 1_002);
  assert.equal(nextRequest, "next-request");
});

test("notification recovery cannot overtake an unfinished Telegram response", async () => {
  const db = createDb();
  db.setPendingTask(9002);
  db.setPendingFailureNotification(true);

  assert.equal(await acquireProcessingLock(
    db, "notification-worker", 1_000,
    { allowPendingHistoryFailureNotifications: true },
  ), null);

  const telegramRecovery = await acquireProcessingLock(
    db, "telegram-recovery", 1_001,
    {
      allowPendingTelegramTasks: true,
      allowPendingHistoryFailureNotifications: true,
    },
  );
  assert.equal(telegramRecovery, "telegram-recovery");
});

test("the processing lock is released after a request completes", async () => {
  const db = createDb();
  const first = await acquireProcessingLock(db, "first", 1_000);
  await releaseProcessingLock(db, first);

  const second = await acquireProcessingLock(db, "second", 1_001);
  assert.equal(second, "second");
  assert.equal(db.getLock().token, "second");
});

test("an expired lock can be recovered after an interrupted Worker request", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "stale", 1_000);
  const recovered = await acquireProcessingLock(db, "recovered", 1_801_001);

  assert.equal(recovered, "recovered");
  assert.equal(db.getLock().token, "recovered");
});

test("a stale request cannot release a newer request's lock", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "old", 1_000);
  await acquireProcessingLock(db, "new", 1_801_001);
  await releaseProcessingLock(db, "old");

  assert.equal(db.getLock().token, "new");
});

test("a history Workflow must prove ownership when renewing the global lock", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "workflow-owner", 1_000);
  db.setJobToken("workflow-owner");
  const renewed = await renewHistoryJobProcessingLock(db, "job-1", 2_000);
  assert.equal(renewed, "workflow-owner");
  assert.equal(db.getLock().leaseUntil, 30 * 60 * 1000 + 2_000);
});



test("a history Workflow cannot resurrect an expired processing lease", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "expired-workflow", 1_000);
  db.setJobToken("expired-workflow");

  await assert.rejects(
    renewHistoryJobProcessingLock(db, "job-1", 1_801_001),
    /no longer owns the global MIB processing lock/,
  );
  assert.equal(db.getLock().token, "expired-workflow");
  assert.equal(db.getLock().leaseUntil, 1_000 + 30 * 60 * 1000);
});

test("a history Workflow extends its active global lock beyond Telegram retry_after", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "workflow-owner", 1_000);
  db.setJobToken("workflow-owner");

  const retryDelayMs = 60 * 60 * 1000;
  const renewed = await extendHistoryJobProcessingLockForRetry(
    db, "job-1", retryDelayMs, 2_000,
  );

  assert.equal(renewed, "workflow-owner");
  assert.equal(
    db.getLock().leaseUntil,
    2_000 + retryDelayMs + PROCESSING_LOCK_TTL_MS,
  );
});

test("a history Workflow cannot extend an already expired lease for a delayed retry", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "expired-workflow", Date.now());
  db.setJobToken("expired-workflow");
  db.expireLock();
  const expiredLease = db.getLock().leaseUntil;

  await assert.rejects(
    extendHistoryJobProcessingLockForRetry(db, "job-1", 60_000, Date.now()),
    /no longer owns the global MIB processing lock/,
  );
  assert.equal(db.getLock().leaseUntil, expiredLease);
});

test("a history Workflow stops when another request owns the global lock", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "old-workflow", 1_000);
  db.setJobToken("old-workflow");
  await acquireProcessingLock(db, "new-request", 1_801_001);
  await assert.rejects(renewHistoryJobProcessingLock(db, "job-1", 1_801_002), /no longer owns the global MIB processing lock/);
  assert.equal(db.getLock().token, "new-request");
});


test("a synchronous webhook can renew its own unexpired processing lease", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "webhook-owner", 1_000);

  const renewed = await renewProcessingLock(db, "webhook-owner", 2_000);

  assert.equal(renewed, true);
  assert.equal(db.getLock().leaseUntil, 30 * 60 * 1000 + 2_000);
});

test("a stale webhook cannot renew an expired lease or overwrite a newer owner", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "old-owner", 1_000);

  const expiredRenewal = await renewProcessingLock(db, "old-owner", 1_801_001);
  assert.equal(expiredRenewal, false);

  await acquireProcessingLock(db, "new-owner", 1_801_002);
  const staleRenewal = await renewProcessingLock(db, "old-owner", 1_801_003);

  assert.equal(staleRenewal, false);
  assert.equal(db.getLock().token, "new-owner");
});

test("a duplicate history job can adopt only an unexpired global processing lease", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "active-job-owner", 1_000);

  const adopted = await adoptHistoryJobProcessingLock(db, "job-1", "active-job-owner", 2_000);

  assert.equal(adopted, true);
  assert.equal(db.getLock().token, "active-job-owner");
  assert.equal(db.getLock().leaseUntil, 30 * 60 * 1000 + 2_000);
  assert.deepEqual(db.getAdoptedJobToken(), {
    token: "active-job-owner",
    jobId: "job-1",
  });
});

test("a duplicate history job cannot resurrect an expired global processing lease", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "expired-job-owner", 1_000);

  const adopted = await adoptHistoryJobProcessingLock(
    db, "job-1", "expired-job-owner", 1_801_001,
  );

  assert.equal(adopted, false);
  assert.equal(db.getLock().token, "expired-job-owner");
  assert.equal(db.getLock().leaseUntil, 1_000 + 30 * 60 * 1000);
  assert.equal(db.getAdoptedJobToken(), null);
});



test("history Workflow commits require the same active global lease owner", async () => {
  const db = createDb();
  const now = Date.now();
  await acquireProcessingLock(db, "workflow-owner", now);
  const job = { processing_lock_token: "workflow-owner" };

  assert.equal(await hasActiveHistoryJobProcessingLock(db, job), true);

  db.expireLock();
  assert.equal(await hasActiveHistoryJobProcessingLock(db, job), false);

  await acquireProcessingLock(db, "replacement-owner", Date.now());
  assert.equal(await hasActiveHistoryJobProcessingLock(db, job), false);
  assert.equal(await hasActiveHistoryJobProcessingLock(db, {
    processing_lock_token: "replacement-owner",
  }), true);
});
