import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";

const TABLES = [
  {
    name: "chats",
    columns: ["chat_id", "chat_type", "title", "username", "first_seen_at", "updated_at"],
    keys: ["chat_id"],
  },
  {
    name: "users",
    columns: ["user_id", "username", "first_name", "last_name", "first_seen_at", "updated_at"],
    keys: ["user_id"],
  },
  {
    name: "authorized_users",
    columns: ["user_id", "authorized_by", "authorized_at"],
    keys: ["user_id"],
  },
  {
    name: "authorized_chats",
    columns: ["chat_id", "chat_type", "title", "authorized_by", "authorized_at"],
    keys: ["chat_id"],
  },
  {
    name: "messages",
    columns: ["message_id", "chat_id", "user_id", "message_date", "edited_at", "text", "content_type", "reply_to_message_id", "is_edited"],
    keys: ["chat_id", "message_id"],
  },
  {
    name: "bot_messages",
    columns: ["chat_id", "message_id", "message_date", "text", "reply_to_message_id"],
    keys: ["chat_id", "message_id"],
  },
];

export async function importD1Data(db, data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new TypeError("D1 export must be a JSON object keyed by table name");
  }
  const allowedTables = new Set(TABLES.map(table => table.name));
  for (const name of Object.keys(data)) {
    if (!allowedTables.has(name)) throw new Error(`Unsupported table in D1 export: ${name}`);
    if (!Array.isArray(data[name])) throw new TypeError(`D1 export table ${name} must contain an array`);
  }

  const counts = {};
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    for (const table of TABLES) {
      const rows = data[table.name] || [];
      counts[table.name] = rows.length;
      if (!rows.length) continue;

      const columns = table.columns.filter(column => Object.hasOwn(rows[0], column));
      if (!columns.length || rows.some(row => columns.some(column => !Object.hasOwn(row, column)))) {
        throw new Error(`Inconsistent columns in D1 export table ${table.name}`);
      }
      const unknownColumns = rows.flatMap(row => Object.keys(row).filter(column => !table.columns.includes(column)));
      if (unknownColumns.length) {
        throw new Error(`Unsupported column in ${table.name}: ${unknownColumns[0]}`);
      }

      const updateColumns = columns.filter(column => !table.keys.includes(column));
      const conflict = updateColumns.length
        ? `DO UPDATE SET ${updateColumns.map(column => `"${column}" = EXCLUDED."${column}"`).join(", ")}`
        : "DO NOTHING";

      for (let offset = 0; offset < rows.length; offset += 200) {
        const batch = rows.slice(offset, offset + 200);
        const values = [];
        const tuples = batch.map(row => {
          const placeholders = columns.map(column => {
            values.push(row[column]);
            return `$${values.length}`;
          });
          return `(${placeholders.join(", ")})`;
        });
        const sql = `INSERT INTO "${table.name}" (${columns.map(column => `"${column}"`).join(", ")}) VALUES ${tuples.join(", ")} ON CONFLICT (${table.keys.map(column => `"${column}"`).join(", ")}) ${conflict}`;
        await client.query(sql, values);
      }
    }
    await client.query("COMMIT");
    return counts;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const inputPath = process.argv[2];
  if (!inputPath) throw new Error("Usage: node scripts/import-postgres-data.js <d1-data.json>");
  const data = JSON.parse(await readFile(path.resolve(inputPath), "utf8"));
  const db = createPostgresDatabase(process.env);
  try {
    await initializePostgresDatabase(db);
    const counts = await importD1Data(db, data);
    console.log("D1 data imported into PostgreSQL:");
    for (const [table, count] of Object.entries(counts)) console.log(`  ${table}: ${count} rows`);
  } finally {
    await db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error("D1 to PostgreSQL import failed:", error);
    process.exitCode = 1;
  });
}
