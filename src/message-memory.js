import { advanceTelegramUpdateDeliveryInTransaction } from "./telegram-update-tasks.js";
import { appendProfileRevision, summarizeProfileChanges } from "./profile-revisions.js";

const RETENTION_HIGH_WATER = 27000;
const RETENTION_TARGET = 25000;
const RETENTION_BATCH = RETENTION_HIGH_WATER - RETENTION_TARGET;

function textValue(value) {
  return typeof value === "string" && value.trim() ? value : null;
}

function telegramDate(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) throw new Error("Telegram message date is invalid");
  return new Date(value * 1000);
}

async function ensureChat(tx, chat, now) {
  await tx.prepare(
    "INSERT INTO chats (chat_id, chat_type, title, username, updated_at) " +
    "VALUES (?, ?, ?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET " +
    "chat_type = excluded.chat_type, title = COALESCE(excluded.title, chats.title), " +
    "username = COALESCE(excluded.username, chats.username), updated_at = excluded.updated_at"
  ).bind(chat.id, chat.type, chat.title || chat.first_name || null, chat.username || null, now).run();
}

async function ensureUser(tx, user, now) {
  if (user?.id == null) return;
  await tx.prepare(
    "INSERT INTO users (user_id, username, first_name, last_name, updated_at) " +
    "VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET " +
    "username = excluded.username, first_name = excluded.first_name, " +
    "last_name = excluded.last_name, updated_at = excluded.updated_at"
  ).bind(user.id, user.username || null, user.first_name || null, user.last_name || null, now).run();
}

async function withChatLock(tx, chatId) {
  await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
    .bind(String(chatId)).run();
}

async function assertHistoryDeliveryOwnership(tx, historyDelivery) {
  if (!historyDelivery) return;
  const { jobId, processingLockToken } = historyDelivery;
  if (!processingLockToken) {
    throw new Error("History delivery checkpoint requires its Workflow lock token");
  }
  await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
  const job = await tx.prepare(
    "SELECT status, processing_lock_token FROM history_analysis_jobs WHERE id = ?"
  ).bind(jobId).first();
  if (job?.status !== "sending" || job.processing_lock_token !== processingLockToken) {
    throw new Error("History delivery checkpoint no longer belongs to this Workflow");
  }
  const active = await tx.prepare(
    "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ? " +
    "AND lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint"
  ).bind(processingLockToken).first();
  if (!active?.token) {
    throw new Error("History delivery checkpoint lost its global processing lease");
  }
}

async function checkpointHistoryFailureNotification(tx, delivery, messageId) {
  const jobId = delivery?.jobId;
  const claimedAt = delivery?.claimedAt;
  if (!jobId || !claimedAt || messageId == null) {
    throw new Error("History failure notification checkpoint requires its job, claim, and Telegram message ID");
  }

  const checkpointed = await tx.prepare(
    "UPDATE history_analysis_job_notifications AS notice SET telegram_message_id = ?, updated_at = NOW() " +
    "FROM history_analysis_jobs AS job WHERE notice.job_id = ? AND job.id = notice.job_id " +
    "AND job.status = 'failed' AND notice.status = 'sending' AND notice.claimed_at = ? " +
    "AND notice.telegram_message_id IS NULL RETURNING notice.job_id"
  ).bind(messageId, jobId, claimedAt).first();
  if (checkpointed?.job_id) return true;

  // A retry of the same Telegram update/message is idempotent after a committed
  // transaction, even if its acknowledgement was lost.
  const existing = await tx.prepare(
    "SELECT job_id FROM history_analysis_job_notifications " +
    "WHERE job_id = ? AND telegram_message_id = ?"
  ).bind(jobId, messageId).first();
  if (existing?.job_id) return true;

  throw new Error("History failure notification checkpoint no longer belongs to this delivery lease");
}

async function rewindPersonalityMemoryCursor(tx, chatId, beforeMessageId) {
  const chat = await tx.prepare(
    "SELECT chat_type FROM chats WHERE chat_id = ?"
  ).bind(chatId).first();
  if (!["group", "supergroup"].includes(chat?.chat_type)) return;

  await tx.prepare(
    "INSERT INTO chat_personality_memory_state " +
    "(chat_id, last_processed_message_id, needs_processing, updated_at) " +
    "VALUES (?, NULL, FALSE, NOW()) ON CONFLICT(chat_id) DO UPDATE SET " +
    "last_processed_message_id = CASE " +
    "WHEN chat_personality_memory_state.last_processed_message_id IS NULL THEN NULL " +
    "ELSE LEAST(chat_personality_memory_state.last_processed_message_id, ?::bigint - 1) END, " +
    "needs_processing = FALSE, next_attempt_at = NULL, updated_at = NOW()"
  ).bind(chatId, beforeMessageId).run();
}

async function markChatMemoryNeedsManualRebuild(tx, chatId, { needsRebuild = false } = {}) {
  await tx.prepare(
    "INSERT INTO chat_memory_state (chat_id, needs_processing, needs_rebuild, updated_at) " +
    "VALUES (?, FALSE, ?, NOW()) ON CONFLICT(chat_id) DO UPDATE SET " +
    "needs_processing = FALSE, needs_rebuild = chat_memory_state.needs_rebuild OR excluded.needs_rebuild, " +
    "updated_at = NOW()"
  ).bind(chatId, needsRebuild).run();
}

async function syncParticipantInteractionEvent(tx, chatId, messageId, {
  replyToUserId = null,
  replyToSenderType = null,
  allowInsert = true,
} = {}) {
  const source = await tx.prepare(
    "SELECT source.message_id::text AS source_message_id, " +
    "source.reply_to_message_id::text AS target_message_id, " +
    "source.user_id::text AS actor_user_id, source.sender_type AS actor_sender_type, " +
    "source.message_date::text AS occurred_at, " +
    "COALESCE(?::bigint, parent.user_id)::text AS target_user_id, " +
    "COALESCE(?, parent.sender_type) AS target_sender_type " +
    "FROM messages AS source " +
    "LEFT JOIN messages AS parent ON parent.chat_id = source.chat_id " +
    "AND parent.message_id = source.reply_to_message_id " +
    "WHERE source.chat_id = ? AND source.message_id = ?"
  ).bind(replyToUserId, replyToSenderType, chatId, messageId).first();

  const actorUserId = source?.actor_user_id == null ? null : String(source.actor_user_id);
  let targetUserId = source?.target_user_id == null ? null : String(source.target_user_id);
  let targetSenderType = source?.target_sender_type || null;

  // A reply can outlive its parent message under retention. If Telegram omits
  // reply_to_message.from on a later edit, preserve the already verified edge
  // only while the source still points to the same parent and author.
  if (source?.target_message_id && !targetUserId && actorUserId) {
    const previous = await tx.prepare(
      "SELECT target_user_id::text AS target_user_id FROM participant_interaction_events " +
      "WHERE chat_id = ? AND source_message_id = ? AND actor_user_id = ? AND target_message_id = ?"
    ).bind(chatId, messageId, actorUserId, source.target_message_id).first();
    if (previous?.target_user_id) {
      targetUserId = String(previous.target_user_id);
      targetSenderType = "user";
    }
  }

  const eligible = source?.actor_sender_type === "user" &&
    source.target_message_id != null &&
    actorUserId != null &&
    targetUserId != null &&
    targetSenderType === "user" &&
    actorUserId !== targetUserId;

  if (!eligible) {
    await tx.prepare(
      "DELETE FROM participant_interaction_events WHERE chat_id = ? AND source_message_id = ?"
    ).bind(chatId, messageId).run();
    return false;
  }

  // Use the same per-user advisory locks as Creator /block so an interaction
  // cannot race into existence after either participant has been blocked.
  for (const userId of [actorUserId, targetUserId].sort()) {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(`mib-profile:${userId}`).run();
  }
  const blocked = await tx.prepare(
    "SELECT user_id FROM blocked_users WHERE user_id IN (?, ?) LIMIT 1"
  ).bind(actorUserId, targetUserId).first();
  if (blocked) {
    await tx.prepare(
      "DELETE FROM participant_interaction_events WHERE chat_id = ? AND source_message_id = ?"
    ).bind(chatId, messageId).run();
    return false;
  }

  if (!allowInsert) {
    // An edit may reconcile an observed edge, but may not resurrect an event
    // that predates journal activation or was purged by a participant block.
    const updated = await tx.prepare(
      "UPDATE participant_interaction_events SET target_message_id = ?, actor_user_id = ?, " +
      "target_user_id = ?, occurred_at = ?::timestamptz " +
      "WHERE chat_id = ? AND source_message_id = ? RETURNING source_message_id"
    ).bind(source.target_message_id, actorUserId, targetUserId, source.occurred_at, chatId, messageId).first();
    return Boolean(updated?.source_message_id);
  }

  const journal = await tx.prepare(
    "SELECT started_at FROM participant_interaction_journal_state WHERE chat_id = ?"
  ).bind(chatId).first();
  if (!journal?.started_at || new Date(source.occurred_at).getTime() < new Date(journal.started_at).getTime()) {
    return false;
  }

  await tx.prepare(
    "INSERT INTO participant_interaction_events " +
    "(chat_id, source_message_id, target_message_id, actor_user_id, target_user_id, occurred_at) " +
    "VALUES (?, ?, ?, ?, ?, ?::timestamptz) " +
    "ON CONFLICT(chat_id, source_message_id, interaction_type) DO UPDATE SET " +
    "target_message_id = excluded.target_message_id, " +
    "actor_user_id = excluded.actor_user_id, " +
    "target_user_id = excluded.target_user_id, " +
    "occurred_at = excluded.occurred_at"
  ).bind(chatId, messageId, source.target_message_id, actorUserId, targetUserId, source.occurred_at).run();
  return true;
}

async function updateParticipantStats(tx, { chatId, userId, messageDate, contentKind }) {
  const statDate = messageDate.toISOString().slice(0, 10);
  const userDay = await tx.prepare(
    "INSERT INTO user_daily_stats " +
    "(chat_id, user_id, stat_date, total_messages, text_messages, caption_messages) " +
    "VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(chat_id, user_id, stat_date) DO NOTHING"
  ).bind(chatId, userId, statDate, contentKind === "text" ? 1 : 0, contentKind === "caption" ? 1 : 0).run();

  if (!userDay.meta?.changes) {
    await tx.prepare(
      "UPDATE user_daily_stats SET total_messages = total_messages + 1, " +
      "text_messages = text_messages + ?, caption_messages = caption_messages + ?, updated_at = NOW() " +
      "WHERE chat_id = ? AND user_id = ? AND stat_date = ?"
    ).bind(contentKind === "text" ? 1 : 0, contentKind === "caption" ? 1 : 0, chatId, userId, statDate).run();
  }

  await tx.prepare(
    "INSERT INTO chat_daily_stats " +
    "(chat_id, stat_date, total_messages, text_messages, caption_messages, unique_users) " +
    "VALUES (?, ?, 1, ?, ?, ?) ON CONFLICT(chat_id, stat_date) DO UPDATE SET " +
    "total_messages = chat_daily_stats.total_messages + 1, " +
    "text_messages = chat_daily_stats.text_messages + excluded.text_messages, " +
    "caption_messages = chat_daily_stats.caption_messages + excluded.caption_messages, " +
    "unique_users = chat_daily_stats.unique_users + excluded.unique_users, updated_at = NOW()"
  ).bind(chatId, statDate, contentKind === "text" ? 1 : 0,
    contentKind === "caption" ? 1 : 0, userDay.meta?.changes ? 1 : 0).run();
}

async function adjustContentKindStats(tx, { chatId, userId, messageDate, oldKind, newKind }) {
  if (oldKind === newKind || !userId) return;
  const statDate = messageDate.toISOString().slice(0, 10);
  const oldColumn = oldKind === "text" ? "text_messages" : "caption_messages";
  const newColumn = newKind === "text" ? "text_messages" : "caption_messages";
  const update = "UPDATE ";
  await tx.prepare(
    update + "user_daily_stats SET " + oldColumn + " = GREATEST(0, " + oldColumn + " - 1), " +
    newColumn + " = " + newColumn + " + 1, updated_at = NOW() " +
    "WHERE chat_id = ? AND user_id = ? AND stat_date = ?"
  ).bind(chatId, userId, statDate).run();
  await tx.prepare(
    update + "chat_daily_stats SET " + oldColumn + " = GREATEST(0, " + oldColumn + " - 1), " +
    newColumn + " = " + newColumn + " + 1, updated_at = NOW() WHERE chat_id = ? AND stat_date = ?"
  ).bind(chatId, statDate).run();
}

async function enforceRetention(tx, chatId, { force = false } = {}) {
  const count = await tx.prepare(
    "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ?"
  ).bind(chatId).first();
  const currentCount = Number(count?.count || 0);
  if (force ? currentCount <= RETENTION_TARGET : currentCount < RETENTION_HIGH_WATER) return 0;
  const deleteLimit = force
    ? currentCount - RETENTION_TARGET
    : RETENTION_BATCH;

  const deleted = await tx.prepare(
    "WITH oldest AS MATERIALIZED (" +
    " SELECT stored.chat_id, stored.message_id FROM messages AS stored WHERE stored.chat_id = ? " +
    " AND NOT EXISTS (SELECT 1 FROM history_analysis_job_messages AS jm " +
    " JOIN history_analysis_jobs AS job ON job.id = jm.job_id " +
    " WHERE jm.chat_id = stored.chat_id AND jm.message_id = stored.message_id AND job.status = 'sending' " +
    " AND job.send_claimed_at > NOW() - INTERVAL '1 hour') " +
    " ORDER BY stored.message_date ASC, stored.message_id ASC LIMIT ? " +
    "), affected_topics AS (" +
    " SELECT DISTINCT source.topic_id FROM memory_topic_messages AS source " +
    " JOIN oldest ON oldest.chat_id = source.chat_id AND (" +
    " oldest.message_id = source.message_id OR EXISTS (" +
    " SELECT 1 FROM messages AS reply_source WHERE reply_source.chat_id = source.chat_id " +
    " AND reply_source.message_id = source.message_id AND reply_source.reply_to_message_id = oldest.message_id)) " +
    "), stale_topics AS (" +
    " UPDATE memory_topics SET status = 'stale', updated_at = NOW() " +
    " WHERE chat_id = ? AND id IN (SELECT topic_id FROM affected_topics) RETURNING id " +
    "), removed AS (" +
    " DELETE FROM messages AS stored USING oldest " +
    " WHERE stored.chat_id = oldest.chat_id AND stored.message_id = oldest.message_id " +
    " RETURNING stored.message_id " +
    ") SELECT COUNT(*)::integer AS deleted_count, " +
    "(SELECT COUNT(*)::integer FROM stale_topics) AS stale_count FROM removed"
  ).bind(chatId, deleteLimit, chatId).first();

  await tx.prepare(
    "DELETE FROM memory_topics AS topic WHERE topic.chat_id = ? " +
    "AND NOT EXISTS (SELECT 1 FROM memory_topic_messages AS source " +
    "WHERE source.chat_id = topic.chat_id AND source.topic_id = topic.id)"
  ).bind(chatId).run();

  if (Number(deleted?.deleted_count || 0) > 0) {
    await markChatMemoryNeedsManualRebuild(tx, chatId, { needsRebuild: true });
  }
  return Number(deleted?.deleted_count || 0);
}

async function markEditedSourcesStale(tx, chatId, messageId) {
  const changed = await tx.prepare(
    "UPDATE memory_topics AS topic SET status = 'stale', updated_at = NOW() " +
    "WHERE topic.chat_id = ? AND EXISTS (" +
    "SELECT 1 FROM memory_topic_messages AS source " +
    "WHERE source.chat_id = topic.chat_id AND source.topic_id = topic.id AND (" +
    "source.message_id = ? OR EXISTS (" +
    "SELECT 1 FROM messages AS reply_source WHERE reply_source.chat_id = source.chat_id " +
    "AND reply_source.message_id = source.message_id AND reply_source.reply_to_message_id = ?)))"
  ).bind(chatId, messageId, messageId).run();
  if (changed.meta?.changes) {
    await markChatMemoryNeedsManualRebuild(tx, chatId, { needsRebuild: true });
  }
}

async function invalidateParticipantProfileEvidence(tx, chatId, messageId, changeSource) {
  const candidates = await tx.prepare(
    "SELECT user_id::text AS user_id, profile FROM participant_profiles WHERE chat_id = ?"
  ).bind(chatId).all();
  const fields = [
    "self_reported", "interests", "communication_style", "values",
    "observed_behaviors", "personality_traits", "third_party_opinions",
  ];
  const targetId = String(messageId);
  const sourceNotes = {
    source_message_edited: "Пересмотрены факты после редактирования исходного сообщения",
    source_message_removed: "Пересмотрены факты после удаления исходного сообщения",
  };
  if (!Object.hasOwn(sourceNotes, changeSource)) {
    throw new TypeError("Invalid profile evidence change source");
  }

  const parseProfile = value => {
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        return null;
      }
    }
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  };

  for (const candidate of candidates.results || []) {
    const candidateProfile = parseProfile(candidate.profile);
    if (!candidateProfile) continue;
    const mayContainEvidence = fields.some(field =>
      Array.isArray(candidateProfile[field]) && candidateProfile[field].some(fact =>
        fact && typeof fact === "object" &&
        Array.isArray(fact.source_message_ids) &&
        fact.source_message_ids.map(String).includes(targetId)
      )
    );
    if (!mayContainEvidence) continue;

    // Creator edits use the same row lock. Re-read after acquiring it so a
    // concurrent manual correction is the baseline for this source revision,
    // rather than an older profile snapshot that could overwrite the edit.
    const row = await tx.prepare(
      "SELECT user_id::text AS user_id, profile, revision FROM participant_profiles " +
      "WHERE chat_id = ? AND user_id = ? FOR UPDATE"
    ).bind(chatId, candidate.user_id).first();
    if (!row) continue;
    const profile = parseProfile(row.profile);
    if (!profile) continue;
    const next = { ...profile };
    let changed = false;

    for (const field of fields) {
      if (!Array.isArray(profile[field])) continue;
      next[field] = profile[field].flatMap(fact => {
        if (!fact || typeof fact !== "object" || !Array.isArray(fact.source_message_ids)) {
          return [fact];
        }
        const sourceIds = fact.source_message_ids.map(String);
        if (!sourceIds.includes(targetId)) return [fact];
        changed = true;
        const remaining = sourceIds.filter(id => id !== targetId);
        if (!remaining.length) return [];

        const basis = String(fact.basis || "observed_behavior");
        if (field === "personality_traits" && basis !== "self_reported" &&
            (basis !== "repeated_pattern" || remaining.length < 3)) {
          return [];
        }

        const nextFact = { ...fact, source_message_ids: remaining };
        if (basis !== "self_reported") {
          if (remaining.length < 2) nextFact.confidence = "low";
          else if (remaining.length < 3 && nextFact.confidence === "high") {
            nextFact.confidence = "medium";
          }
        }
        return [nextFact];
      });
    }

    if (!changed) continue;
    const actualRevision = Number.isSafeInteger(Number(row.revision)) ? Number(row.revision) : 0;
    const nextRevision = actualRevision + 1;
    const summary = summarizeProfileChanges(profile, next);
    await appendProfileRevision(tx, {
      chatId,
      userId: row.user_id,
      revision: nextRevision,
      profile: next,
      source: changeSource,
      note: sourceNotes[changeSource],
      summary,
    });
    // Keep an empty shell after the last supported fact disappears. Removing
    // the row would reset its next revision to 1 while the revision journal
    // still contains the prior 1..N entries, violating the unique history key.
    const updated = await tx.prepare(
      "UPDATE participant_profiles SET profile = ?::jsonb, " +
      "revision = ?, updated_at = NOW(), " +
      "analyzed_through_message_id = GREATEST(COALESCE(analyzed_through_message_id, 0), " +
      "COALESCE((SELECT MAX(message_id) FROM messages WHERE chat_id = participant_profiles.chat_id), 0)) " +
      "WHERE chat_id = ? AND user_id = ? AND revision = ?"
    ).bind(JSON.stringify(next), nextRevision, chatId, row.user_id, actualRevision).run();
    if (Number(updated.meta?.changes || 0) !== 1) {
      throw new Error("Profile changed while its source evidence was being reconciled");
    }
  }
}

async function removeEditedMessage(db, message) {
  if (!message?.chat?.id || message.message_id == null) {
    return { stored: false, reason: "invalid_message" };
  }
  return db.transaction(async tx => {
    await withChatLock(tx, message.chat.id);
    const existing = await tx.prepare(
      "SELECT message_id FROM messages WHERE chat_id = ? AND message_id = ?"
    ).bind(message.chat.id, message.message_id).first();
    if (!existing) {
      await tx.prepare(
        "DELETE FROM participant_interaction_events WHERE chat_id = ? AND source_message_id = ?"
      ).bind(message.chat.id, message.message_id).run();
      return { stored: false, reason: "not_found" };
    }

    await tx.prepare(
      "DELETE FROM participant_interaction_events WHERE chat_id = ? AND source_message_id = ?"
    ).bind(message.chat.id, message.message_id).run();
    await markEditedSourcesStale(tx, message.chat.id, message.message_id);
    await invalidateParticipantProfileEvidence(tx, message.chat.id, message.message_id, "source_message_removed");
    await rewindPersonalityMemoryCursor(tx, message.chat.id, String(message.message_id));
    await tx.prepare("DELETE FROM messages WHERE chat_id = ? AND message_id = ?")
      .bind(message.chat.id, message.message_id).run();
    await markChatMemoryNeedsManualRebuild(tx, message.chat.id, { needsRebuild: true });
    await tx.prepare(
      "DELETE FROM memory_topics AS topic WHERE topic.chat_id = ? " +
      "AND NOT EXISTS (SELECT 1 FROM memory_topic_messages AS source " +
      "WHERE source.chat_id = topic.chat_id AND source.topic_id = topic.id)"
    ).bind(message.chat.id).run();
    return { stored: false, removed: true };
  });
}

async function persistMessage(db, input, {
  skipHistoryJobInvalidationForJobId = null,
  historyDelivery = null,
  historyFailureNotificationDelivery = null,
  telegramTaskDelivery = null,
  deferRetention = false,
} = {}) {
  const { chat, messageId, user, text, contentKind, messageDate, editedAt,
    replyToMessageId, replyToUser, replyToSenderType, senderType, isEdited } = input;
  if (!chat?.id || !Number.isFinite(Number(messageId)) || !text || !contentKind) {
    return { stored: false, reason: "no_text" };
  }

  return db.transaction(async tx => {
    await withChatLock(tx, chat.id);
    if (historyDelivery && senderType === "bot") {
      await assertHistoryDeliveryOwnership(tx, historyDelivery);
    }
    if (historyFailureNotificationDelivery && senderType !== "bot") {
      throw new Error("History failure notifications must be stored as MIB messages");
    }
    const now = new Date().toISOString();
    await ensureChat(tx, chat, now);
    if (senderType === "user") await ensureUser(tx, user, now);
    if (replyToSenderType === "user" && replyToUser?.id != null) {
      const blockedReplyAuthor = await tx.prepare(
        "SELECT user_id FROM blocked_users WHERE user_id = ?"
      ).bind(replyToUser.id).first();
      if (!blockedReplyAuthor) await ensureUser(tx, replyToUser, now);
    }

    const existing = await tx.prepare(
      "SELECT user_id, message_date, content_kind, text FROM messages WHERE chat_id = ? AND message_id = ?"
    ).bind(chat.id, messageId).first();

    if (existing && !isEdited) {
      if (historyDelivery && senderType === "bot") {
        await tx.prepare(
          "INSERT INTO history_analysis_job_deliveries " +
          "(job_id, part_index, part_count, telegram_message_id) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(job_id, part_index) DO NOTHING"
        ).bind(historyDelivery.jobId, historyDelivery.partIndex, historyDelivery.partCount, messageId).run();
      }
      if (historyFailureNotificationDelivery) {
        await checkpointHistoryFailureNotification(tx, historyFailureNotificationDelivery, messageId);
      }
      if (telegramTaskDelivery) {
        const checkpointed = await advanceTelegramUpdateDeliveryInTransaction(
          tx, telegramTaskDelivery.updateId, telegramTaskDelivery.token,
          telegramTaskDelivery.expectedPartIndex, messageId,
        );
        if (!checkpointed) throw new Error("Telegram task delivery checkpoint could not be committed with its message");
      }
      return {
        stored: false,
        duplicate: true,
        deliveryCheckpointed: Boolean(historyDelivery || historyFailureNotificationDelivery || telegramTaskDelivery),
      };
    }

    if (existing && isEdited) {
      if (existing.text !== text || existing.content_kind !== contentKind) {
        await tx.prepare(
          "DELETE FROM history_analysis_job_messages AS source USING history_analysis_jobs AS job " +
          "WHERE source.job_id = job.id AND source.chat_id = ? AND source.message_id = ? " +
          "AND job.status IN ('queued', 'running', 'completed', 'sending') " +
          "AND (job.status <> 'sending' OR job.send_claimed_at IS NULL " +
          "OR job.send_claimed_at <= NOW() - INTERVAL '1 hour')"
        ).bind(chat.id, messageId).run();
      }
      await tx.prepare(
        "UPDATE messages SET edited_at = ?, text = ?, content_kind = ?, " +
        "reply_to_message_id = ?, is_edited = TRUE WHERE chat_id = ? AND message_id = ?"
      ).bind(editedAt || now, text, contentKind, replyToMessageId, chat.id, messageId).run();
      if (replyToMessageId != null) {
        await syncParticipantInteractionEvent(tx, chat.id, messageId, {
          replyToUserId: replyToUser?.id ?? null,
          replyToSenderType,
          allowInsert: false,
        });
      } else {
        await tx.prepare(
          "DELETE FROM participant_interaction_events WHERE chat_id = ? AND source_message_id = ?"
        ).bind(chat.id, messageId).run();
      }
      await invalidateParticipantProfileEvidence(tx, chat.id, messageId, "source_message_edited");
      await adjustContentKindStats(tx, {
        chatId: chat.id,
        userId: existing.user_id,
        messageDate: new Date(existing.message_date),
        oldKind: existing.content_kind,
        newKind: contentKind,
      });
      await markEditedSourcesStale(tx, chat.id, messageId);
      await rewindPersonalityMemoryCursor(tx, chat.id, String(messageId));
      await markChatMemoryNeedsManualRebuild(tx, chat.id, { needsRebuild: true });
      return { stored: true, edited: true };
    }

    const inserted = await tx.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, edited_at, " +
      "text, content_kind, reply_to_message_id, is_edited) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(chat_id, message_id) DO NOTHING RETURNING message_id"
    ).bind(chat.id, messageId, senderType === "user" ? user?.id ?? null : null,
      senderType, messageDate, editedAt, text, contentKind, replyToMessageId, Boolean(isEdited)).first();

    // RETURNING makes first-insert detection explicit and keeps duplicate updates idempotent.
    const wasInserted = Boolean(inserted);
    if (wasInserted && replyToMessageId != null) {
      await syncParticipantInteractionEvent(tx, chat.id, messageId, {
        replyToUserId: replyToUser?.id ?? null,
        replyToSenderType,
      });
    }
    if (wasInserted && senderType === "user" && user?.id != null) {
      await updateParticipantStats(tx, {
        chatId: chat.id, userId: user.id, messageDate: new Date(messageDate), contentKind,
      });
    }
    if (historyDelivery && senderType === "bot") {
      await tx.prepare(
        "INSERT INTO history_analysis_job_deliveries " +
        "(job_id, part_index, part_count, telegram_message_id) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(job_id, part_index) DO NOTHING"
      ).bind(historyDelivery.jobId, historyDelivery.partIndex, historyDelivery.partCount, messageId).run();
    }
    if (historyFailureNotificationDelivery) {
      await checkpointHistoryFailureNotification(tx, historyFailureNotificationDelivery, messageId);
    }
    if (telegramTaskDelivery) {
      const checkpointed = await advanceTelegramUpdateDeliveryInTransaction(
        tx, telegramTaskDelivery.updateId, telegramTaskDelivery.token,
        telegramTaskDelivery.expectedPartIndex, messageId,
      );
      if (!checkpointed) throw new Error("Telegram task delivery checkpoint could not be committed with its message");
    }
    if (wasInserted && skipHistoryJobInvalidationForJobId) {
      await tx.prepare(
        "SELECT set_config('mib.skip_history_job_invalidation', ?, true)"
      ).bind(String(skipHistoryJobInvalidationForJobId)).run();
    }
    if (wasInserted && !deferRetention) await enforceRetention(tx, chat.id);
    return {
      stored: wasInserted,
      duplicate: !wasInserted,
      deliveryCheckpointed: Boolean(historyDelivery || historyFailureNotificationDelivery || telegramTaskDelivery),
    };
  });
}

export async function storeIncomingMessage(db, message, isEdited = false, { ignoreSlashCommand = false } = {}) {
  const text = textValue(message?.text) || textValue(message?.caption);
  const isSearchCommand = /^\/search(?:@[a-zA-Z0-9_]+)?(?:\s|$)/i.test((text || "").trim());
  if (ignoreSlashCommand && /^\s*\//.test(text || "") && !isSearchCommand) {
    return { stored: false, reason: "command_ignored_while_busy" };
  }
  if (!text || (/^\s*\//.test(text) && !isSearchCommand)) {
    if (isEdited) return removeEditedMessage(db, message);
    return { stored: false, reason: "not_conversational_text" };
  }
  const contentKind = textValue(message?.text) ? "text" : "caption";
  const messageDate = telegramDate(message.date);
  const editedAt = isEdited && message.edit_date ? telegramDate(message.edit_date) : null;
  return persistMessage(db, {
    chat: message.chat, messageId: message.message_id, user: message.from, text,
    contentKind, messageDate, editedAt,
    replyToMessageId: message.reply_to_message?.message_id ?? null,
    replyToUser: message.reply_to_message?.from || null,
    replyToSenderType: message.reply_to_message?.from?.is_bot === true
      ? "bot"
      : message.reply_to_message?.from?.id != null ? "user" : null,
    senderType: "user", isEdited,
  });
}

export async function storeBotMessage(db, sentMessage, options = {}) {
  if (options.persistHistory === false) {
    if (options.historyDelivery || options.telegramTaskDelivery) {
      await db.transaction(async tx => {
        if (options.historyDelivery) {
          const { jobId, partIndex, partCount } = options.historyDelivery;
          await assertHistoryDeliveryOwnership(tx, options.historyDelivery);
          await tx.prepare(
            "INSERT INTO history_analysis_job_deliveries " +
            "(job_id, part_index, part_count, telegram_message_id) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(job_id, part_index) DO NOTHING"
          ).bind(jobId, partIndex, partCount, sentMessage?.message_id).run();
        }
        if (options.telegramTaskDelivery) {
          const checkpointed = await advanceTelegramUpdateDeliveryInTransaction(
            tx, options.telegramTaskDelivery.updateId, options.telegramTaskDelivery.token,
            options.telegramTaskDelivery.expectedPartIndex, sentMessage?.message_id,
          );
          if (!checkpointed) throw new Error("Telegram task delivery checkpoint could not be committed with its message");
        }
      });
      return { stored: false, reason: "history_persistence_disabled", deliveryCheckpointed: true };
    }
    return { stored: false, reason: "history_persistence_disabled" };
  }
  const text = textValue(sentMessage?.text);
  if (!text) return { stored: false, reason: "no_text" };
  return persistMessage(db, {
    chat: sentMessage.chat,
    messageId: sentMessage.message_id,
    user: null,
    text,
    contentKind: "text",
    messageDate: telegramDate(sentMessage.date || Math.floor(Date.now() / 1000)),
    editedAt: null,
    replyToMessageId: sentMessage.reply_to_message?.message_id ?? null,
    senderType: "bot",
    isEdited: false,
  }, options);
}

export async function hasStoredBotReply(db, chatId, messageId) {
  const row = await db.prepare(
    "SELECT message_id FROM messages WHERE chat_id = ? AND sender_type = 'bot' " +
    "AND reply_to_message_id = ? LIMIT 1"
  ).bind(chatId, messageId).first();
  return Boolean(row);
}

export async function getRecentDialogueContext(db, chatId, currentMessageId, limit = 50) {
  const result = await db.prepare(
    "SELECT message.message_id, message.message_date, message.text, " +
    "CASE WHEN message.sender_type = 'bot' THEN 'Миб' " +
    "WHEN u.username IS NOT NULL THEN '@' || u.username " +
    "ELSE COALESCE(NULLIF(trim(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), 'Участник') " +
    "END AS author FROM messages AS message " +
    "LEFT JOIN users AS u ON u.user_id = message.user_id " +
    "WHERE message.chat_id = ? AND message.message_id < ? " +
    "ORDER BY message.message_date DESC, message.message_id DESC LIMIT ?"
  ).bind(chatId, currentMessageId, limit).all();

  return (result.results || []).reverse().map(row =>
    "[" + row.author + "; message_id=" + row.message_id + "] " + String(row.text).slice(0, 1000)
  ).join("\n");
}

export async function enforceMessageRetention(db, chatId, options = {}) {
  return db.transaction(async tx => {
    await withChatLock(tx, chatId);
    return enforceRetention(tx, chatId, options);
  });
}
