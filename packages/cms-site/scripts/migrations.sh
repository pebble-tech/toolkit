#!/usr/bin/env bash
# Expand and contract: a migration added or changed by a pull request must not
# destroy or tighten what the release still serving traffic uses, because the
# old code runs against the new schema while a deploy rolls out. DROP TABLE,
# DROP COLUMN, RENAME, a column type change, SET/DROP NOT NULL and a NOT NULL
# column added without a DEFAULT fail the check unless that file carries a line
#
#   -- contract: <why it is safe (inside the up() SQL; leading spaces are fine), naming the release that stopped using the old shape>
#
# The dialect says where the SQL lives, and the caller must name it (GUARD_DIALECT, set by `--dialect`; there is no
# default, because reading the wrong place would pass a destructive migration):
#
#   payload-up   Payload's Postgres adapter writes its migrations through drizzle-kit as TypeScript files
#                (<dir>/*.ts, index.ts aside) whose `up` function holds the SQL; only `up` is read (`down` always
#                drops).
#   drizzle-sql  drizzle-kit's own output: <dir>/*.sql, the whole file is the SQL.
#
# Both read the contract line with optional leading spaces.
#
# GUARD_MIGRATIONS_DIR is the folder of migrations, relative to the repository root. The patterns match drizzle-kit's
# statements: `DROP TABLE "t"`,
# `ALTER TABLE "t" DROP COLUMN "c"`, `RENAME COLUMN "a" TO "b"`, `RENAME TO "t2"`,
# `ALTER COLUMN "c" SET DATA TYPE …`, `ALTER COLUMN "c" SET NOT NULL` and
# `ADD COLUMN "c" <type> NOT NULL` (a DEFAULT, a serial type or a GENERATED
# column fills existing and new rows, so those pass). A unique index or constraint on an existing table fails too.
#
#   pebble-site-guard migrations --dialect payload-up|drizzle-sql [--dir apps/cms/src/migrations] <base-sha>
set -euo pipefail

base="${1:?base sha}"
cd "$(git rev-parse --show-toplevel)"
head="$(git rev-parse HEAD)"
dialect="${GUARD_DIALECT:?GUARD_DIALECT: payload-up or drizzle-sql}"
dir="${GUARD_MIGRATIONS_DIR:?GUARD_MIGRATIONS_DIR: the migrations folder, relative to the repository root}"
case "$dialect" in
  payload-up) glob="$dir/*.ts" ;;
  drizzle-sql) glob="$dir/*.sql" ;;
  *) echo "migrations-check: unknown dialect $dialect (payload-up or drizzle-sql)"; exit 1 ;;
esac

# The SQL of one file at HEAD: the body of up() for payload-up, the whole file for drizzle-sql.
read_sql() {
  case "$dialect" in
    payload-up) git show "$head:$1" | sed -n '/export async function up/,/export async function down/p' ;;
    drizzle-sql) git show "$head:$1" ;;
  esac
}

pattern='drop[[:space:]]+(table|column)|rename[[:space:]]+(column|to)|alter[[:space:]]+column[[:space:]]+"?[a-z0-9_]+"?[[:space:]]+set[[:space:]]+not[[:space:]]+null|drop[[:space:]]+not[[:space:]]+null|alter[[:space:]]+column[[:space:]]+"?[a-z0-9_]+"?[[:space:]]+(set[[:space:]]+data[[:space:]])?type'
# A plain assignment, not a process substitution, so a diff that cannot resolve
# the base (a shallow clone, a wrong sha) stops the script under set -e instead
# of reading as "no migrations changed". A rename or copy is judged by its new path.
files="$(git diff --name-only --diff-filter=AMRC "$base" "$head" -- "$glob")"
files="$(grep -v '/index\.ts$' <<<"$files" || true)"
status=0
while IFS= read -r file; do
  [ -z "$file" ] && continue
  sql="$(read_sql "$file")"
  if grep -qE '^[[:space:]]*--[[:space:]]*contract:[[:space:]]*[^[:space:]]' <<<"$sql"; then
    echo "migrations-check: $file carries a contract line: $(grep -m1 -E '^[[:space:]]*--[[:space:]]*contract:' <<<"$sql")"
    continue
  fi
  hits="$(
    grep -inE "$pattern" <<<"$sql" || true
    grep -inE 'add[[:space:]]+column[^;]*not[[:space:]]+null' <<<"$sql" | grep -viE '[[:space:]](default|generated)[[:space:]]|serial[[:space:]]' || true
    # A unique index or constraint on a table this file does not create tightens rows the old release still writes
    # (and fails on existing duplicates). One on a table the same file creates is new, so it passes.
    created="$(grep -ioE 'create[[:space:]]+table[[:space:]]+"[a-z0-9_]+"\."[a-z0-9_]+"' <<<"$sql" | grep -oE '"[a-z0-9_]+"\."[a-z0-9_]+"' || true)"
    { grep -inE 'create[[:space:]]+unique[[:space:]]+index|add[[:space:]]+constraint[^;]*[[:space:]]unique' <<<"$sql" || true; } | while IFS= read -r line; do
      [ -z "$line" ] && continue
      table="$(grep -oiE '(on|alter[[:space:]]+table)[[:space:]]+"[a-z0-9_]+"\."[a-z0-9_]+"' <<<"$line" | grep -oE '"[a-z0-9_]+"\."[a-z0-9_]+"' | head -1)"
      if [ -z "$table" ] || ! grep -qxF "$table" <<<"$created"; then echo "$line"; fi
    done
  )"
  if [ -n "$hits" ]; then
    echo "migrations-check: $file changes what running code may still use:"
    echo "$hits" | sed 's/^/  /'
    status=1
  fi
done <<<"$files"

if [ "$status" -ne 0 ]; then
  echo "migrations-check: ship the additive half first and the removal one release later, then add a '-- contract: <reason>' line to that file naming the release that stopped using the old shape"
fi
[ "$status" -eq 0 ] && echo "migrations-check: ok"
exit "$status"
