export function isCreator(message, env) {
  const configuredId = env?.CREATOR_TELEGRAM_ID;
  const senderId = message?.from?.id;
  return configuredId !== undefined && configuredId !== null && String(configuredId).trim() !== "" &&
    senderId !== undefined && senderId !== null &&
    String(senderId) === String(configuredId);
}
