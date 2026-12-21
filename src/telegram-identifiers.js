export function parseTelegramUpdateId(value) {
  const text = String(value || "").trim();
  if (!/^[0-9]{1,16}$/.test(text)) return null;
  const id = Number(text);
  return Number.isSafeInteger(id) && id >= 0 ? id : null;
}


/**
 * Resolves the user ID behind a replied-to message.
 * Bot accounts are valid targets too; hidden-user and chat forwards do not expose
 * a usable Telegram user ID and therefore return null.
 */
export function getTelegramReplyTargetUserId(replyToMessage) {
  const forwardOrigin = replyToMessage?.forward_origin;
  if (forwardOrigin) {
    if (forwardOrigin.type !== "user") return null;
    return forwardOrigin.sender_user?.id ?? null;
  }
  return replyToMessage?.from?.id ?? null;
}
