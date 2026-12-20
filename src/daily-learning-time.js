export const DAILY_LEARNING_TIME_ZONE = "Europe/Kyiv";
export const DAILY_LEARNING_START_MINUTE = 5 * 60;
export const DAILY_LEARNING_END_MINUTE = 6 * 60;
export const DAILY_LEARNING_QUIET_START_MINUTE = 4 * 60 + 45;

function kyivDateTimeParts(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("A valid date is required");
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: DAILY_LEARNING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(
    parts.filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)])
  );
}

export function getKyivDateKey(value = new Date()) {
  const parts = kyivDateTimeParts(value);
  return String(parts.year).padStart(4, "0") + "-" +
    String(parts.month).padStart(2, "0") + "-" +
    String(parts.day).padStart(2, "0");
}

export function isDailyLearningQuietWindow(value = new Date()) {
  const parts = kyivDateTimeParts(value);
  const minuteOfDay = parts.hour * 60 + parts.minute;
  return minuteOfDay >= DAILY_LEARNING_QUIET_START_MINUTE &&
    minuteOfDay < DAILY_LEARNING_END_MINUTE;
}

export function getKyivLocalEpoch(dateKey, hour, minute = 0) {
  const match = String(dateKey).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new TypeError("Learning date must use YYYY-MM-DD");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (!Number.isInteger(hour) || hour < 0 || hour > 23 ||
      !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new RangeError("Local hour and minute are outside their valid ranges");
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (calendarCheck.getUTCFullYear() !== year ||
      calendarCheck.getUTCMonth() !== month - 1 ||
      calendarCheck.getUTCDate() !== day) {
    throw new RangeError("Learning date is not a valid calendar date");
  }

  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidate = targetAsUtc;
  for (let attempt = 0; attempt < 5; attempt++) {
    const actual = kyivDateTimeParts(new Date(candidate));
    const actualAsUtc = Date.UTC(
      actual.year, actual.month - 1, actual.day,
      actual.hour, actual.minute, actual.second, 0,
    );
    const adjustment = targetAsUtc - actualAsUtc;
    if (adjustment === 0) return candidate;
    candidate += adjustment;
  }
  throw new Error("Could not resolve the requested Europe/Kyiv local time");
}

export function getDailyLearningWindow(dateKey) {
  return {
    startAt: getKyivLocalEpoch(dateKey, 5, 0),
    endAt: getKyivLocalEpoch(dateKey, 6, 0),
  };
}
