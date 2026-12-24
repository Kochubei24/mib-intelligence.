export const CREATOR_REACTION_EMOJIS = Object.freeze([
  "👍",
  "❤️",
  "🔥",
  "😂",
  "😮",
  "😢",
  "👏",
  "🎉",
  "🤔",
  "👀",
  "💯",
  "🤝",
]);

export function normalizeCreatorReaction(value) {
  if (value === null) return { valid: true, emoji: null };
  if (typeof value !== "string") return { valid: false, emoji: null };
  const emoji = value.trim();
  return CREATOR_REACTION_EMOJIS.includes(emoji)
    ? { valid: true, emoji }
    : { valid: false, emoji: null };
}
