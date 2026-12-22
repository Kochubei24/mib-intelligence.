import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

const { Pool } = pg;
const port = 3187;
const output = [];
const adminUrl = new URL(process.env.DATABASE_URL);
adminUrl.pathname = "/postgres";
const smokeUrl = new URL(process.env.DATABASE_URL);
smokeUrl.pathname = "/mib_nitro_smoke";
const adminPool = new Pool({ connectionString: adminUrl.toString(), max: 1 });
let smokePool;
let child;

try {
  await adminPool.query("DROP DATABASE IF EXISTS mib_nitro_smoke WITH (FORCE)");
  await adminPool.query("CREATE DATABASE mib_nitro_smoke");

  child = spawn("npx", ["nitro", "preview", "--host", "127.0.0.1", "--port", String(port)], {
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      DATABASE_URL: smokeUrl.toString(),
      CRON_SECRET: "mib-smoke-cron-secret",
      HOST: "127.0.0.1",
      PORT: String(port),
      NITRO_HOST: "127.0.0.1",
      NITRO_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", chunk => output.push(String(chunk)));
  child.stderr.on("data", chunk => output.push(String(chunk)));

  let response = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (child.exitCode !== null) {
      throw new Error("Nitro preview exited before becoming ready");
    }
    try {
      response = await fetch("http://127.0.0.1:" + port + "/api/health");
      if (response.ok) break;
    } catch {}
    await delay(500);
  }

  if (!response?.ok) {
    throw new Error("Nitro preview health route did not return HTTP 200");
  }
  const health = await response.json();
  if (health?.ok !== true || health?.status !== "running") {
    throw new Error("Nitro preview returned an unexpected health response");
  }

  const cleanupUrl = "http://127.0.0.1:" + port + "/api/cron/cleanup-history-jobs";
  const recoveryUrl = "http://127.0.0.1:" + port + "/api/cron/recover-history-jobs";
  for (const [name, url] of [["cleanup", cleanupUrl], ["recovery", recoveryUrl]]) {
    const unauthorized = await fetch(url);
    if (unauthorized.status !== 401) {
      throw new Error("Scheduled " + name + " route did not reject unauthenticated requests");
    }
    const invalidAuthorization = await fetch(url, {
      headers: { authorization: "Bearer invalid-smoke-secret" },
    });
    if (invalidAuthorization.status !== 401) {
      throw new Error("Scheduled " + name + " route did not reject an invalid bearer token");
    }
    const wrongMethod = await fetch(url, { method: "POST" });
    if (wrongMethod.status !== 405) {
      throw new Error("Scheduled " + name + " route accepted a non-GET request");
    }
  }

  const authorization = { authorization: "Bearer mib-smoke-cron-secret" };
  const authorizedCleanup = await fetch(cleanupUrl, { headers: authorization });
  if (!authorizedCleanup.ok) {
    throw new Error("Scheduled cleanup route did not complete an authenticated cleanup run");
  }
  const cleanupResult = await authorizedCleanup.json();
  if (cleanupResult?.ok !== true || cleanupResult?.cleanup?.jobsPruned !== 0) {
    throw new Error("Scheduled cleanup route returned unexpected results for an empty database");
  }

  const authorizedRecovery = await fetch(recoveryUrl, { headers: authorization });
  if (!authorizedRecovery.ok) {
    throw new Error("Scheduled recovery route did not complete an authenticated recovery run");
  }
  const recoveryResult = await authorizedRecovery.json();
  if (
    recoveryResult?.ok !== true ||
    recoveryResult?.recovery?.checked !== 0 ||
    recoveryResult?.notifications?.claimed !== 0
  ) {
    throw new Error("Scheduled recovery route returned unexpected results for an empty database");
  }

  const webhookRoute = await fetch("http://127.0.0.1:" + port + "/webhook");
  if (webhookRoute.status !== 405) {
    throw new Error("Nitro-native webhook route was not registered as POST-only");
  }

  const peopleRoute = await fetch("http://127.0.0.1:" + port + "/api/control/people?chatId=-1001234567890");
  if (![401, 503].includes(peopleRoute.status)) {
    throw new Error("Creator-only participant directory API route was not registered or did not fail closed");
  }

  const operationsRoute = await fetch("http://127.0.0.1:" + port + "/api/control/operations");
  if (![401, 503].includes(operationsRoute.status)) {
    throw new Error("Creator-only operations API route was not registered or did not fail closed");
  }
  const commandRepliesRoute = await fetch("http://127.0.0.1:" + port + "/api/control/command-replies");
  if (![401, 503].includes(commandRepliesRoute.status)) {
    throw new Error("Creator-only command replies API route was not registered or did not fail closed");
  }

  const securityRoute = await fetch("http://127.0.0.1:" + port + "/api/control/security");
  if (![401, 503].includes(securityRoute.status)) {
    throw new Error("Creator-only security API route was not registered or did not fail closed");
  }

  smokePool = new Pool({ connectionString: smokeUrl.toString(), max: 1 });
  const migrations = await smokePool.query(
    "SELECT version FROM schema_migrations ORDER BY version"
  );
  const versions = migrations.rows.map(row => row.version);
  const expected = [
    "001_postgres.sql",
    "002_text_only_memory.sql",
    "003_thematic_memory_worker.sql",
    "004_history_analysis_jobs.sql",
    "005_history_analysis_delivery.sql",
    "006_history_analysis_failure_notifications.sql",
    "007_history_workflow_start_retries.sql",
    "008_history_analysis_processing_lock.sql",
    "009_ignored_telegram_updates.sql",
    "010_telegram_update_receipts.sql",
    "011_pending_thematic_memory.sql",
    "012_telegram_response_delivery.sql",
    "013_history_notification_delivery.sql",
    "014_telegram_update_tasks.sql",
    "015_telegram_delivery_retry_schedule.sql",
    "016_history_analysis_execution_generation.sql",
    "017_absolute_request_deadlines.sql",
    "018_personality_memory.sql",
    "019_telegram_delivery_and_chat_migration.sql",
    "020_control_center_community_controls.sql",
    "021_control_center_operations_journal.sql",
    "022_command_reply_templates.sql",
    "023_control_center_security_settings.sql",
    "024_personality_profile_revisions.sql",
    "025_daily_learning.sql",
    "026_manual_memory_learning.sql",
    "027_per_community_slash_commands.sql",
    "028_history_analysis_topic_catalog.sql",
    "029_history_analysis_topic_selections.sql",
    "030_profile_evidence_reconciliation.sql",
    "031_participant_interaction_events.sql",
    "032_chat_scoped_memory_migration_cascades.sql",
  ];
  if (JSON.stringify(versions) !== JSON.stringify(expected)) {
    throw new Error("Nitro preview did not apply the complete versioned migration set");
  }

  const profileRevisionConstraint = await smokePool.query(
    "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint " +
    "WHERE conrelid = 'participant_profile_revisions'::regclass " +
    "AND conname = 'participant_profile_revisions_change_source_check'"
  );
  const profileRevisionDefinition = profileRevisionConstraint.rows[0]?.definition || "";
  if (!profileRevisionDefinition.includes("source_message_edited") ||
      !profileRevisionDefinition.includes("source_message_removed")) {
    throw new Error("Nitro preview did not install profile evidence revision sources");
  }

  const chatMigrationConstraints = await smokePool.query(
    "SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint " +
    "WHERE conname IN ('participant_profile_revisions_chat_id_fkey', 'daily_learning_chat_snapshots_chat_id_fkey')"
  );
  const chatMigrationDefinitions = new Map(
    chatMigrationConstraints.rows.map(row => [row.conname, row.definition || ""])
  );
  if (
    !String(chatMigrationDefinitions.get("participant_profile_revisions_chat_id_fkey") || "").includes("ON UPDATE CASCADE") ||
    !String(chatMigrationDefinitions.get("daily_learning_chat_snapshots_chat_id_fkey") || "").includes("ON UPDATE CASCADE")
  ) {
    throw new Error("Nitro preview did not install chat-ID cascades for all later-added memory tables");
  }

  const controlSchema = await smokePool.query(
    "SELECT column_name, is_nullable, column_default FROM information_schema.columns " +
    "WHERE table_schema = 'public' AND table_name = 'authorized_chats' " +
    "AND column_name IN ('responses_paused', 'slash_commands_enabled')"
  );
  const pauseColumn = controlSchema.rows.find(row => row.column_name === "responses_paused");
  const slashCommandsColumn = controlSchema.rows.find(row => row.column_name === "slash_commands_enabled");
  const controlTables = await smokePool.query(
    "SELECT to_regclass('public.control_audit_events') AS audit_table, " +
    "to_regclass('public.mib_control_message_requests') AS request_table"
  );
  if (
    !pauseColumn ||
    pauseColumn.is_nullable !== "NO" ||
    !String(pauseColumn.column_default || "").includes("false") ||
    !slashCommandsColumn ||
    slashCommandsColumn.is_nullable !== "NO" ||
    !String(slashCommandsColumn.column_default || "").includes("false") ||
    !controlTables.rows[0]?.audit_table ||
    !controlTables.rows[0]?.request_table ||
    !(await smokePool.query("SELECT to_regclass('public.mib_operation_events') AS event_table")).rows[0]?.event_table ||
    !(await smokePool.query("SELECT to_regclass('public.command_reply_templates') AS reply_table")).rows[0]?.reply_table ||
    !(await smokePool.query("SELECT to_regclass('public.control_sessions') AS sessions_table")).rows[0]?.sessions_table ||
    !(await smokePool.query("SELECT to_regclass('public.control_global_settings') AS settings_table")).rows[0]?.settings_table ||
    !(await smokePool.query("SELECT to_regclass('public.participant_profile_revisions') AS profile_revisions_table")).rows[0]?.profile_revisions_table
  ) {
    throw new Error("Control Center community, slash-command, journal, command reply, security, and profile revision schema was not fully applied");
  }

  process.stdout.write("Nitro Vercel health, protected maintenance routes, and clean-database migration smoke tests passed.\n");
} catch (error) {
  process.stderr.write(output.join(""));
  throw error;
} finally {
  if (child?.pid) {
    try {
      if (process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {}
    await delay(500);
    try {
      if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {}
    await Promise.race([
      new Promise(resolve => child.once("close", resolve)),
      delay(1000),
    ]);
  }
  await smokePool?.end().catch(() => {});
  await adminPool.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity " +
    "WHERE datname = 'mib_nitro_smoke' AND pid <> pg_backend_pid()"
  ).catch(() => {});
  await adminPool.query("DROP DATABASE IF EXISTS mib_nitro_smoke").catch(() => {});
  await adminPool.end();
}
