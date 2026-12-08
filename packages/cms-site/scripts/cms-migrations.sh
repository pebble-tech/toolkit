#!/usr/bin/env bash
# The CMS's collections and its committed migrations must agree, and the PR's migrations must apply on top of main's.
# On a throwaway database (dropped at the end):
#
#   1. apply the migrations as they are at <base-sha> (main), when it has any;
#   2. apply the PR's migrations on top;
#   3. ask Payload for a new migration from the collections (`migrate:create --skip-empty`, into a scratch copy of
#      the migrations folder): any file it writes means a collection changed with no committed migration.
#
# A migration that main already has must not change in the PR: it has run on staging and production and will not run
# again. Run `pnpm cms:migrate:create <name>` after changing a collection, and commit the files it writes.
#
#   PG_ADMIN_URL=postgresql://postgres:postgres@localhost:5432/postgres pebble-site-guard cms-migrations [--cms-dir apps/cms] [base-sha]
set -euo pipefail

base="${1:-}"
admin_url="${PG_ADMIN_URL:?PG_ADMIN_URL: a login that may create and drop databases}"
root="$(git rev-parse --show-toplevel)"
cd "$root"
cms="${GUARD_CMS_DIR:-apps/cms}"
# `apps/cms/` and `./apps/cms` name the same folder; a doubled slash would make git look up a path that is not there.
cms="${cms#./}"
while [ "${cms%/}" != "$cms" ]; do cms="${cms%/}"; done
dir="$cms/src/migrations"
db="cms_check_$$"
# Scratch copies of the migration folders, one directory per run. Inside the CMS app, so a copied migration resolves its
# imports (@payloadcms/db-postgres) from its node_modules. Removed again when the run ends.
mkdir -p "$root/$cms/.migration-check"
scratch="$(mktemp -d "$root/$cms/.migration-check/run.XXXXXX")"
# Replace the database name in the admin URL (keeps credentials, host and query string).
db_url="$(node -e 'const u = new URL(process.argv[1]); u.pathname = "/" + process.argv[2]; console.log(u.toString())' "$admin_url" "$db")"

cleanup() {
  psql "$admin_url" -qc "drop database if exists $db" > /dev/null || true
  rm -rf "$scratch"
  rmdir "$root/$cms/.migration-check" 2> /dev/null || true
}
trap cleanup EXIT


psql "$admin_url" -qc "create database $db" > /dev/null
# Pulumi creates the schema in real stages (owned by <db>_owner); here the check does.
psql "$db_url" -qc 'create schema cms' > /dev/null

# @pebbletech/cms refuses to load without R2 settings outside development and test; placeholders are enough, since
# nothing here uploads, and with them the collections carry the storage plugin's fields as every real stage does.
# GNU timeout is not on a stock macOS PATH (coreutils installs it as gtimeout): use whichever exists, else run unbounded.
if command -v timeout > /dev/null; then limit=(timeout 120)
elif command -v gtimeout > /dev/null; then limit=(gtimeout 120)
else limit=(); fi
payload() {
  (cd "$root/$cms" && DATABASE_URL="$db_url" PAYLOAD_SECRET="$(openssl rand -hex 32)" \
    R2_BUCKET=check R2_ACCOUNT_ID=check R2_ACCESS_KEY_ID=check R2_SECRET_ACCESS_KEY=check \
    ${limit[@]+"${limit[@]}"} pnpm -s exec payload "$@")
}

status=0
if [ -n "$base" ]; then
  if ! git cat-file -e "$base^{commit}" 2> /dev/null; then
    echo "cms-migrations: base $base is not available in this clone (fetch-depth: 0?)"
    exit 1
  fi
  changed="$(git diff --name-only --diff-filter=MDR "$base" HEAD -- "$dir" | grep -E '\.(ts|json)$' | grep -v '/index\.ts$' || true)"
  if [ -n "$changed" ]; then
    echo "cms-migrations: these migrations are on main already and must not change (add a new one instead):"
    printf '  %s\n' "$changed"
    status=1
  fi
  if git cat-file -e "$base:$dir" 2> /dev/null; then
    mkdir -p "$scratch/base"
    git archive "$base" "$dir" | tar -x -C "$scratch/base"
    echo "cms-migrations: applying main's migrations ($base)"
    CMS_MIGRATION_DIR="$scratch/base/$dir" payload migrate
  else
    echo "cms-migrations: main has no migrations yet"
  fi
fi

echo "cms-migrations: applying this branch's migrations"
payload migrate

mkdir -p "$scratch/head"
# A CMS with no migrations yet has no folder: the scratch copy is then empty, and any file Payload writes is drift.
if [ -d "$root/$dir" ]; then cp -R "$root/$dir/." "$scratch/head/"; fi
before="$(find "$scratch/head" -type f | wc -l)"
CMS_MIGRATION_DIR="$scratch/head" payload migrate:create drift_check --skip-empty > "$scratch/create.log" 2>&1 ||
  { cat "$scratch/create.log"; exit 1; }
after="$(find "$scratch/head" -type f | wc -l)"
if [ "$after" -ne "$before" ]; then
  echo "cms-migrations: the collections differ from the committed migrations. Payload would write:"
  find "$scratch/head" -name '*drift_check*.ts' -exec sed -n '/export async function up/,/export async function down/p' {} + |
    grep -vE '^export async function down' | sed 's/^/  /'
  echo "cms-migrations: run 'pnpm cms:migrate:create <name>' and commit the files it writes"
  status=1
fi

[ "$status" -eq 0 ] && echo "cms-migrations: ok"
exit "$status"
