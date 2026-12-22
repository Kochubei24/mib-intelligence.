function normalizeTelegramChatId(value) {
  if (value == null || !/^-?\d{1,20}$/.test(String(value))) return null;
  try { const id=BigInt(String(value)); return id<0n?id.toString():null; } catch { return null; }
}
function compareBigIntStrings(a,b){const x=BigInt(a),y=BigInt(b);return x<y?-1:x>y?1:0;}

export function extractTelegramChatMigration(message) {
  if (!message?.chat?.id) return null;
  const oldChatId=message.migrate_to_chat_id!=null
    ? normalizeTelegramChatId(message.chat.id):normalizeTelegramChatId(message.migrate_from_chat_id);
  const newChatId=message.migrate_to_chat_id!=null
    ? normalizeTelegramChatId(message.migrate_to_chat_id):normalizeTelegramChatId(message.chat.id);
  if(!oldChatId||!newChatId||oldChatId===newChatId)return null;
  return {oldChatId,newChatId,title:typeof message.chat.title==="string"&&message.chat.title.trim()
    ?message.chat.title.trim().slice(0,255):null};
}
export async function listPendingTelegramChatMigrations(db,limit=20){
  const safe=Math.max(1,Math.min(100,Math.trunc(limit)||20));
  const r=await db.prepare(
    "SELECT old_chat_id::text AS old_chat_id,new_chat_id::text AS new_chat_id,last_error,attempt_count,updated_at "+
    "FROM mib_telegram_chat_migrations WHERE status='pending' ORDER BY updated_at ASC LIMIT ?"
  ).bind(safe).all();
  return r.results||[];
}
export async function getPendingTelegramChatMigration(db,chatId){
  const id=normalizeTelegramChatId(chatId);if(!id)return null;
  return db.prepare(
    "SELECT old_chat_id::text AS old_chat_id,new_chat_id::text AS new_chat_id,last_error "+
    "FROM mib_telegram_chat_migrations WHERE (old_chat_id=? OR new_chat_id=?) AND status='pending'"
  ).bind(id,id).first();
}
async function saveMigrationError(tx,oldId,message){
  await tx.prepare(
    "UPDATE mib_telegram_chat_migrations SET last_error=?,attempt_count=attempt_count+1,updated_at=NOW() "+
    "WHERE old_chat_id=? AND status='pending'"
  ).bind(String(message||"Unknown migration error").slice(0,1000),oldId).run();
}
async function destinationHasData(tx,id){
  const r=await tx.prepare(
    "SELECT (EXISTS(SELECT 1 FROM messages WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM chat_daily_stats WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM user_daily_stats WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM memory_topics WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM memory_topic_messages WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM chat_memory_state WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM history_analysis_jobs WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM history_analysis_job_messages WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM history_analysis_topic_selections WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM mib_telegram_update_tasks WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM participant_profiles WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM participant_profile_revisions WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM daily_learning_chat_snapshots WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM mib_control_message_requests WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM control_audit_events WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM mib_operation_events WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM participant_interaction_journal_state WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM participant_interaction_events WHERE chat_id=?) OR "+
    "EXISTS(SELECT 1 FROM chat_personality_memory_state WHERE chat_id=?)) AS has_data"
  ).bind(id,id,id,id,id,id,id,id,id,id,id,id,id,id,id,id,id,id,id).first();
  return Boolean(r?.has_data);
}
export async function migrateTelegramGroupChat(db,oldValue,newValue,{
  title=null,allowProcessingLockToken=null,allowUpdateId=null,allowTaskLeaseToken=null,
}={}){
  const oldId=normalizeTelegramChatId(oldValue),newId=normalizeTelegramChatId(newValue);
  if(!oldId||!newId||oldId===newId)return {status:"invalid"};
  return db.transaction(async tx=>{
    for(const id of [oldId,newId].sort(compareBigIntStrings))
      await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text,0))").bind(id).run();
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot',0))").run();
    const map=await tx.prepare(
      "SELECT old_chat_id::text AS old_chat_id,new_chat_id::text AS new_chat_id,status "+
      "FROM mib_telegram_chat_migrations WHERE old_chat_id=? OR new_chat_id=? FOR UPDATE"
    ).bind(oldId,newId).first();
    if(map&&(String(map.old_chat_id)!==oldId||String(map.new_chat_id)!==newId))
      return {status:"conflict",reason:"chat_id_already_mapped"};
    if(map?.status==="completed")return {status:"already_completed",oldChatId:oldId,newChatId:newId};
    await tx.prepare(
      "INSERT INTO mib_telegram_chat_migrations(old_chat_id,new_chat_id,status) VALUES (?,?,'pending') "+
      "ON CONFLICT(old_chat_id) DO NOTHING"
    ).bind(oldId,newId).run();
    const global=await tx.prepare(
      "SELECT token FROM mib_processing_lock WHERE id=1 AND lease_until>(EXTRACT(EPOCH FROM NOW())*1000)::bigint"
    ).first();
    if(global?.token){
      let owns=false;
      if(global.token===allowProcessingLockToken&&allowUpdateId!=null&&allowTaskLeaseToken){
        const current=await tx.prepare(
          "SELECT update_id FROM mib_telegram_update_tasks WHERE update_id=? AND chat_id=? AND status='delivering' "+
          "AND processing_lock_token=? AND lease_token=? AND lease_until>NOW()"
        ).bind(Number(allowUpdateId),oldId,allowProcessingLockToken,allowTaskLeaseToken).first();
        owns=Boolean(current?.update_id);
      }
      if(!owns){await saveMigrationError(tx,oldId,"Migration deferred: global MIB response slot is active");return {status:"busy",reason:"global_processing_slot"};}
    }
    const activeMemoryLease=await tx.prepare(
      "SELECT chat_id FROM chat_memory_state WHERE chat_id IN (?,?) "+
      "AND processing_token IS NOT NULL AND processing_until>NOW() "+
      "ORDER BY chat_id LIMIT 1 FOR UPDATE"
    ).bind(oldId,newId).first();
    if(activeMemoryLease){
      await saveMigrationError(tx,oldId,"Migration deferred: thematic or personality memory is processing this community");
      return {status:"busy",reason:"active_memory_worker"};
    }
    const activeTask=await tx.prepare(
      "SELECT update_id FROM mib_telegram_update_tasks WHERE chat_id IN (?,?) "+
      "AND status IN ('processing','prepared','delivering') AND lease_until>NOW() "+
      "AND (?::bigint IS NULL OR update_id<>?::bigint) LIMIT 1"
    ).bind(oldId,newId,allowUpdateId,allowUpdateId).first();
    if(activeTask){await saveMigrationError(tx,oldId,"Migration deferred: another Telegram task is active");return {status:"busy",reason:"active_telegram_task"};}
    const activeJob=await tx.prepare(
      "SELECT id FROM history_analysis_jobs WHERE chat_id IN (?,?) AND "+
      "((status IN ('queued','running') AND processing_deadline_at>NOW()) OR "+
      "(status IN ('completed','sending') AND delivery_deadline_at>NOW())) LIMIT 1"
    ).bind(oldId,newId).first();
    if(activeJob){await saveMigrationError(tx,oldId,"Migration deferred: a history Workflow is active");return {status:"busy",reason:"active_history_workflow"};}
    // Serialize against Creator Control Center operations, which claim their own
    // per-community send request and do not use the webhook's global MIB lock.
    await tx.prepare(
      "SELECT chat_id FROM authorized_chats WHERE chat_id IN (?,?) ORDER BY chat_id FOR UPDATE"
    ).bind(oldId,newId).all();
    const activeManualRequest=await tx.prepare(
      "SELECT request_id::text AS request_id FROM mib_control_message_requests " +
      "WHERE chat_id IN (?,?) AND status='sending' " +
      "AND updated_at>NOW()-INTERVAL '90 seconds' LIMIT 1"
    ).bind(oldId,newId).first();
    if(activeManualRequest){
      await saveMigrationError(tx,oldId,"Migration deferred: a Creator manual message is still being sent");
      return {status:"busy",reason:"active_manual_message"};
    }
    const dest=await tx.prepare("SELECT chat_id FROM chats WHERE chat_id=? FOR UPDATE").bind(newId).first();
    const src=await tx.prepare("SELECT chat_id FROM chats WHERE chat_id=? FOR UPDATE").bind(oldId).first();
    if(await destinationHasData(tx,newId)){
      await saveMigrationError(tx,oldId,"Migration conflict: destination group already contains independent data");
      return {status:"conflict",reason:"destination_contains_data"};
    }
    if(dest&&src)await tx.prepare("DELETE FROM chats WHERE chat_id=?").bind(newId).run();
    if(src){
      await tx.prepare(
        "UPDATE chats SET chat_id=?,chat_type='supergroup',title=COALESCE(?,title),username=NULL,updated_at=NOW() WHERE chat_id=?"
      ).bind(newId,title,oldId).run();
    }else if(!dest){
      const oldAuth=await tx.prepare("SELECT title FROM authorized_chats WHERE chat_id=?").bind(oldId).first();
      if(oldAuth)await tx.prepare(
        "INSERT INTO chats(chat_id,chat_type,title) VALUES (?,'supergroup',COALESCE(?,?)) ON CONFLICT DO NOTHING"
      ).bind(newId,title,oldAuth.title).run();
    }
    const oldAuth=await tx.prepare("SELECT chat_id FROM authorized_chats WHERE chat_id=?").bind(oldId).first();
    const newAuth=await tx.prepare("SELECT chat_id FROM authorized_chats WHERE chat_id=?").bind(newId).first();
    if(oldAuth&&!newAuth)await tx.prepare(
      "UPDATE authorized_chats SET chat_id=?,chat_type='supergroup',title=COALESCE(?,title) WHERE chat_id=?"
    ).bind(newId,title,oldId).run();
    else if(oldAuth&&newAuth){
      // Keep the two post-migration FK children before deleting the old authorization.
      // The target's own rows were checked above and must be absent before this move.
      await tx.prepare("UPDATE participant_interaction_journal_state SET chat_id=? WHERE chat_id=?")
        .bind(newId,oldId).run();
      await tx.prepare("UPDATE daily_learning_chat_snapshots SET chat_id=? WHERE chat_id=?")
        .bind(newId,oldId).run();
      await tx.prepare("DELETE FROM authorized_chats WHERE chat_id=?").bind(oldId).run();
    }

    // These metadata-only Control Center records are not FK children; move their
    // community association explicitly so idempotency and operational history survive.
    await tx.prepare("UPDATE mib_control_message_requests SET chat_id=? WHERE chat_id=?").bind(newId,oldId).run();
    await tx.prepare("UPDATE control_audit_events SET chat_id=? WHERE chat_id=?").bind(newId,oldId).run();
    await tx.prepare("UPDATE mib_operation_events SET chat_id=? WHERE chat_id=?").bind(newId,oldId).run();

    await tx.prepare("UPDATE mib_telegram_update_tasks SET chat_id=? WHERE chat_id=?").bind(newId,oldId).run();
    await tx.prepare("UPDATE history_analysis_topic_selections SET chat_id=? WHERE chat_id=?").bind(newId,oldId).run();
    const errorPattern='%"migrateToChatId":'+newId+'%';
    await tx.prepare(
      "UPDATE mib_telegram_update_tasks SET status='prepared',lease_token=gen_random_uuid()::text,lease_until=NOW(),next_attempt_at=NOW(),"+
      "delivery_deadline_at=NOW()+INTERVAL '1 day',processing_lock_token=NULL,attempt_count=attempt_count+1,updated_at=NOW() "+
      "WHERE chat_id=? AND status='blocked' AND last_error LIKE ? AND response_parts IS NOT NULL "+
      "AND next_part_index<jsonb_array_length(response_parts)"
    ).bind(newId,errorPattern).run();
    if(allowUpdateId!=null&&allowTaskLeaseToken){
      const requeued=await tx.prepare(
        "UPDATE mib_telegram_update_tasks SET status='prepared',lease_token=gen_random_uuid()::text,lease_until=NOW(),next_attempt_at=NOW(),"+
        "delivery_deadline_at=NOW()+INTERVAL '1 day',processing_lock_token=NULL,updated_at=NOW() "+
        "WHERE update_id=? AND chat_id=? AND status='delivering' AND lease_token=? AND response_parts IS NOT NULL "+
        "AND next_part_index<jsonb_array_length(response_parts) RETURNING update_id"
      ).bind(Number(allowUpdateId),newId,allowTaskLeaseToken).first();
      if(!requeued?.update_id)throw new Error("Current Telegram delivery task changed ownership during chat migration");
    }
    await tx.prepare(
      "UPDATE mib_telegram_chat_migrations SET status='completed',attempt_count=attempt_count+1,last_error=NULL,completed_at=NOW(),updated_at=NOW() "+
      "WHERE old_chat_id=?"
    ).bind(oldId).run();
    return {status:"migrated",oldChatId:oldId,newChatId:newId,authorized:Boolean(oldAuth||newAuth)};
  });
}
