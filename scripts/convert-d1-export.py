#!/usr/bin/env python3
"""Convert a Wrangler D1 SQL export into JSON rows for PostgreSQL import."""

import argparse
import json
import sqlite3
from pathlib import Path

REQUIRED_TABLES = ("chats", "users", "messages")

TABLES = (
    "chats",
    "users",
    "messages",
    "authorized_users",
    "authorized_chats",
    "bot_messages",
)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("sql_dump", type=Path)
    parser.add_argument("--output", type=Path, default=Path("d1-data.json"))
    args = parser.parse_args()

    dump = args.sql_dump.read_text(encoding="utf-8")
    connection = sqlite3.connect(":memory:")
    try:
        connection.executescript(dump)
        existing = {
            row[0]
            for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            )
        }
        missing = sorted(set(REQUIRED_TABLES) - existing)
        if missing:
            raise RuntimeError("D1 export is missing required tables: " + ", ".join(missing))

        export = {}
        for table in TABLES:
            if table not in existing:
                export[table] = []
                continue
            cursor = connection.execute(f'SELECT * FROM "{table}"')
            columns = [column[0] for column in cursor.description]
            export[table] = [
                dict(zip(columns, row))
                for row in cursor.fetchall()
            ]

        args.output.write_text(
            json.dumps(export, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        print("D1 export converted to JSON:")
        for table, rows in export.items():
            print(f"  {table}: {len(rows)} rows")
        print(f"Output: {args.output}")
    finally:
        connection.close()


if __name__ == "__main__":
    main()
