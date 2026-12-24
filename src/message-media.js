const MEDIA_DEFINITIONS = [
  ["photo", "Фото", message => Array.isArray(message?.photo) && message.photo.length
    ? [...message.photo].sort((a, b) => Number(b.width || 0) * Number(b.height || 0) - Number(a.width || 0) * Number(a.height || 0))[0]
    : null],
  ["video", "Видео", message => message?.video],
  ["animation", "GIF", message => message?.animation],
  ["audio", "Аудио", message => message?.audio],
  ["voice", "Голосовое сообщение", message => message?.voice],
  ["video_note", "Видеосообщение", message => message?.video_note],
  ["document", "Файл", message => message?.document],
  ["sticker", "Стикер", message => message?.sticker],
];

export function extractTelegramMediaMetadata(message) {
  if (!message || typeof message !== "object") return null;

  for (const [type, label, select] of MEDIA_DEFINITIONS) {
    const file = select(message);
    const fileId = typeof file?.file_id === "string" ? file.file_id.trim() : "";
    if (!fileId || fileId.length > 512) continue;

    const fileSize = Number(file.file_size);
    const width = Number(file.width);
    const height = Number(file.height);
    const duration = Number(file.duration);
    return {
      type,
      label,
      fileId,
      fileUniqueId: typeof file.file_unique_id === "string" ? file.file_unique_id.slice(0, 256) : null,
      fileName: typeof file.file_name === "string" ? file.file_name.slice(0, 255) : null,
      mimeType: typeof file.mime_type === "string" ? file.mime_type.slice(0, 127) : null,
      fileSize: Number.isSafeInteger(fileSize) && fileSize >= 0 ? fileSize : null,
      width: Number.isSafeInteger(width) && width > 0 ? width : null,
      height: Number.isSafeInteger(height) && height > 0 ? height : null,
      duration: Number.isSafeInteger(duration) && duration >= 0 ? duration : null,
      mediaGroupId: typeof message.media_group_id === "string" ? message.media_group_id.slice(0, 128) : null,
    };
  }

  return null;
}

export function normalizeStoredMediaMetadata(value) {
  let media = value;
  if (typeof media === "string") {
    try { media = JSON.parse(media); } catch { return null; }
  }
  if (!media || typeof media !== "object" || Array.isArray(media)) return null;

  const allowedTypes = new Set(["photo", "video", "animation", "audio", "voice", "video_note", "document", "sticker"]);
  const type = String(media.type || "");
  const fileId = typeof media.fileId === "string" ? media.fileId.trim() : "";
  if (!allowedTypes.has(type) || !fileId || fileId.length > 512) return null;

  const label = MEDIA_DEFINITIONS.find(item => item[0] === type)?.[1] || "Вложение";
  return {
    type,
    label,
    fileId,
    fileUniqueId: typeof media.fileUniqueId === "string" ? media.fileUniqueId.slice(0, 256) : null,
    fileName: typeof media.fileName === "string" ? media.fileName.slice(0, 255) : null,
    mimeType: typeof media.mimeType === "string" ? media.mimeType.slice(0, 127) : null,
    fileSize: Number.isSafeInteger(Number(media.fileSize)) && Number(media.fileSize) >= 0 ? Number(media.fileSize) : null,
    width: Number.isSafeInteger(Number(media.width)) && Number(media.width) > 0 ? Number(media.width) : null,
    height: Number.isSafeInteger(Number(media.height)) && Number(media.height) > 0 ? Number(media.height) : null,
    duration: Number.isSafeInteger(Number(media.duration)) && Number(media.duration) >= 0 ? Number(media.duration) : null,
    mediaGroupId: typeof media.mediaGroupId === "string" ? media.mediaGroupId.slice(0, 128) : null,
  };
}

export function buildMediaPlaceholder(media) {
  const normalized = normalizeStoredMediaMetadata(media);
  return normalized ? "[" + normalized.label + "]" : null;
}
