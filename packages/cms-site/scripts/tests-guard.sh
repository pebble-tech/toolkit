#!/usr/bin/env bash
# A pull request must not quietly weaken the tests: no test file deleted and no
# drop in the number of assertions in a changed or deleted test file or test
# helper, unless the PR carries the `tests-reduced` label (the reviewer's
# explicit say-so). Read: `*.test.ts(x)`, `*.spec.ts(x)` (the Playwright specs
# in e2e/), and TS/JS files under a `test/`, `tests/` or `__tests__/` directory,
# where helpers live (docs/standards/testing.md: helpers under `src/test/`, such
# as apps/web/src/test/expect.ts). Nothing else is read. Each file's count is its
# lines matching `expect(`, `expect.soft(`, `expect.poll(` or `assert.<x>(`.
#
#   pebble-site-guard tests-guard <base-sha> [labels...]
set -euo pipefail

base="${1:?base sha}"
shift || true
for label in "$@"; do
  if [ "$label" = "tests-reduced" ]; then
    echo "tests-guard: label tests-reduced present, skipping"
    exit 0
  fi
done
cd "$(git rev-parse --show-toplevel)"
head="$(git rev-parse HEAD)"
# An unavailable base (a shallow clone, a wrong sha) must fail the guard, not read as "nothing changed".
if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  echo "tests-guard: base $base is not available in this clone (fetch-depth: 0?)"
  exit 1
fi

deleted="$(git -c core.quotePath=false diff --name-only --diff-filter=D "$base" "$head" -- '*.test.ts' '*.test.tsx' '*.spec.ts' '*.spec.tsx')"
if [ -n "$deleted" ]; then
  echo "tests-guard: test files deleted without the tests-reduced label:"
  echo "$deleted"
  exit 1
fi

count_expects() {
  # assertions in the given revision's version of a file; 0 when the file is absent there
  git show "$1:$2" 2>/dev/null | grep -cE '\bexpect(\.soft|\.poll)?\(|assert\.[a-zA-Z]+\(' || true
}

# Vitest collects *.test.ts(x), Playwright *.spec.ts(x); a rename from one kind to the other stops it running too.
test_kind() {
  case "$1" in
    *.test.ts|*.test.tsx) echo vitest ;;
    *.spec.ts|*.spec.tsx) echo playwright ;;
    *) echo none ;;
  esac
}

holds_assertions() {
  case "$1" in
    *.test.ts|*.test.tsx|*.spec.ts|*.spec.tsx) return 0 ;;
    *.ts|*.tsx|*.mts|*.cts|*.js|*.jsx|*.mjs|*.cjs) ;;
    *) return 1 ;;
  esac
  case "$1" in
    test/*|*/test/*|tests/*|*/tests/*|__tests__/*|*/__tests__/*) return 0 ;;
    *) return 1 ;;
  esac
}

# A renamed file (R, two paths) is compared with its base path; a deleted one (D) counts 0 on the PR.
status=0
while IFS=$'\t' read -r _ file renamed; do
  [ -z "$file" ] && continue
  now="${renamed:-$file}"
  holds_assertions "$file" || holds_assertions "$now" || continue
  # A test renamed to a name the runner does not collect keeps its assertions but stops running.
  if [ "$(test_kind "$file")" != none ] && [ "$(test_kind "$file")" != "$(test_kind "$now")" ]; then
    echo "tests-guard: $file -> $now is no longer collected by the same runner; label tests-reduced if that is intended"
    status=1
    continue
  fi
  before="$(count_expects "$base" "$file")"
  after="$(count_expects "$head" "$now")"
  if [ "$after" -lt "$before" ]; then
    echo "tests-guard: ${renamed:+$file -> }$now has fewer assertions ($before -> $after); label tests-reduced if that is intended"
    status=1
  fi
# core.quotePath=false: a non-ASCII path (café.ts) comes through as itself, not quoted and escaped.
done < <(git -c core.quotePath=false diff --name-status --diff-filter=MRD "$base" "$head")

[ "$status" -eq 0 ] && echo "tests-guard: ok"
exit "$status"
