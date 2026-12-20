export const GLOBAL_SETTING_CATALOG = Object.freeze({
  response_delay_seconds: {
    label: "Пауза перед ответом",
    description: "Сколько секунд MIB выдерживает перед отправкой обычного ответа.",
    defaultValue: 7,
    min: 0,
    max: 15,
    unit: "сек.",
  },
  context_message_limit: {
    label: "Размер контекста",
    description: "Количество последних сообщений, учитываемых при обычном диалоге.",
    defaultValue: 50,
    min: 20,
    max: 100,
    unit: "сообщений",
  },
});

export function validateGlobalSetting(key, value) {
  const definition = GLOBAL_SETTING_CATALOG[key];
  if (!definition || !Number.isSafeInteger(value)) return null;
  if (value < definition.min || value > definition.max) return null;
  return value;
}

export async function getGlobalSetting(db, key) {
  const definition = GLOBAL_SETTING_CATALOG[key];
  if (!definition) return null;
  try {
    const row = await db.prepare(
      "SELECT setting_value FROM control_global_settings WHERE setting_key = ?"
    ).bind(key).first();
    const stored = row?.setting_value;
    const value = typeof stored === "number"
      ? stored
      : typeof stored === "string"
        ? Number(stored)
        : stored && typeof stored === "object" && !Array.isArray(stored)
          ? Number(stored.value)
          : Number.NaN;
    return validateGlobalSetting(key, value) ?? definition.defaultValue;
  } catch {
    return definition.defaultValue;
  }
}
