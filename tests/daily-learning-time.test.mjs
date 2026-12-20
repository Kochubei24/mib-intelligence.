import test from "node:test";
import assert from "node:assert/strict";
import {
  DAILY_LEARNING_END_MINUTE,
  DAILY_LEARNING_QUIET_START_MINUTE,
  DAILY_LEARNING_START_MINUTE,
  getDailyLearningWindow,
  getKyivDateKey,
  getKyivLocalEpoch,
  isDailyLearningQuietWindow,
} from "../src/daily-learning-time.js";

test("quiet window starts at 04:45 and ends at 06:00 Kyiv time", () => {
  assert.equal(DAILY_LEARNING_QUIET_START_MINUTE, 4 * 60 + 45);
  assert.equal(DAILY_LEARNING_START_MINUTE, 5 * 60);
  assert.equal(DAILY_LEARNING_END_MINUTE, 6 * 60);

  assert.equal(isDailyLearningQuietWindow(new Date("2026-12-21T02:44:59.000Z")), false);
  assert.equal(isDailyLearningQuietWindow(new Date("2026-12-21T02:45:00.000Z")), true);
  assert.equal(isDailyLearningQuietWindow(new Date("2026-12-21T03:00:00.000Z")), true);
  assert.equal(isDailyLearningQuietWindow(new Date("2026-12-21T03:59:59.000Z")), true);
  assert.equal(isDailyLearningQuietWindow(new Date("2026-12-21T04:00:00.000Z")), false);
});

test("05:00 and 06:00 remain Kyiv wall-clock times through winter and summer", () => {
  const winter = getDailyLearningWindow("2026-12-21");
  const summer = getDailyLearningWindow("2026-07-21");

  assert.equal(winter.startAt, Date.UTC(2026, 11, 21, 3, 0));
  assert.equal(winter.endAt, Date.UTC(2026, 11, 21, 4, 0));
  assert.equal(summer.startAt, Date.UTC(2026, 6, 21, 2, 0));
  assert.equal(summer.endAt, Date.UTC(2026, 6, 21, 3, 0));
});

test("Kyiv date keys do not depend on the host runtime timezone", () => {
  assert.equal(getKyivDateKey(new Date("2026-12-20T22:30:00.000Z")), "2026-12-21");
  assert.equal(getKyivDateKey(new Date("2026-07-20T21:30:00.000Z")), "2026-07-21");
});

test("local epoch conversion rejects invalid dates and times", () => {
  assert.throws(() => getKyivLocalEpoch("2026-02-30", 5, 0), /valid calendar date/);
  assert.throws(() => getKyivLocalEpoch("2026-12-21", 24, 0), /valid ranges/);
  assert.throws(() => getKyivLocalEpoch("21-12-2026", 5, 0), /YYYY-MM-DD/);
});
