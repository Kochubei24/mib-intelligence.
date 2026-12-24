import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMediaPlaceholder,
  extractTelegramMediaMetadata,
  normalizeStoredMediaMetadata,
} from "../src/message-media.js";

test("extracts the highest-resolution Telegram photo without copying file bytes", () => {
  const metadata = extractTelegramMediaMetadata({
    photo: [
      { file_id: "small", file_unique_id: "small-u", width: 90, height: 90, file_size: 1200 },
      { file_id: "large", file_unique_id: "large-u", width: 1280, height: 960, file_size: 89000 },
    ],
  });
  assert.equal(metadata.type, "photo");
  assert.equal(metadata.fileId, "large");
  assert.equal(metadata.width, 1280);
  assert.equal(metadata.fileSize, 89000);
  assert.equal("buffer" in metadata, false);
  assert.equal(buildMediaPlaceholder(metadata), "[Фото]");
});

test("extracts video, audio, voice and document descriptors", () => {
  const cases = [
    [{ video: { file_id: "video-id", file_name: "clip.mp4", mime_type: "video/mp4" } }, "video", "[Видео]"],
    [{ audio: { file_id: "audio-id", duration: 12, mime_type: "audio/mpeg" } }, "audio", "[Аудио]"],
    [{ voice: { file_id: "voice-id", duration: 4, mime_type: "audio/ogg" } }, "voice", "[Голосовое сообщение]"],
    [{ document: { file_id: "doc-id", file_name: "report.pdf", file_size: 400 } }, "document", "[Файл]"],
  ];
  for (const [message, expectedType, expectedPlaceholder] of cases) {
    const metadata = extractTelegramMediaMetadata(message);
    assert.equal(metadata.type, expectedType);
    assert.equal(buildMediaPlaceholder(metadata), expectedPlaceholder);
  }
});

test("ignores malformed or unsupported media payloads", () => {
  assert.equal(extractTelegramMediaMetadata({ text: "hello" }), null);
  assert.equal(extractTelegramMediaMetadata({ photo: [{ width: 100, height: 100 }] }), null);
  assert.equal(normalizeStoredMediaMetadata("{not-json"), null);
  assert.equal(normalizeStoredMediaMetadata({ type: "photo", fileId: "" }), null);
});

test("normalizes only safe metadata and rejects unknown types", () => {
  const metadata = normalizeStoredMediaMetadata({
    type: "document",
    fileId: "telegram-file-id",
    fileName: "report.pdf",
    mimeType: "application/pdf",
    fileSize: 500,
    arbitrarySecret: "not exposed",
  });
  assert.deepEqual(metadata, {
    type: "document",
    label: "Файл",
    fileId: "telegram-file-id",
    fileUniqueId: null,
    fileName: "report.pdf",
    mimeType: "application/pdf",
    fileSize: 500,
    width: null,
    height: null,
    duration: null,
    mediaGroupId: null,
  });
  assert.equal(normalizeStoredMediaMetadata({ type: "unknown", fileId: "id" }), null);
});
