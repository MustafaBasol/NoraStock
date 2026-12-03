#!/usr/bin/env bash
# Regression test for deploy/staging-rehearsal/migrate.sh against STUBS (no docker, no network, no host paths):
#   - export / export2 never delete an existing bundle and write run-specific directories <root>/<org>/<runId>
#   - later phases use exactly the exported bundle (pointer), or the lexicographically latest run directory
#   - a referenced bundle that is missing REFUSES the organization (the importer is never invoked on another bundle)
# Usage: bash deploy/staging-rehearsal/test/migrate.test.sh
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SCRIPT="$HERE/../migrate.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
FAILS=0
ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILS=$((FAILS+1)); }
check() { if eval "$2"; then ok "$1"; else fail "$1"; fi; }

export NM=$T/nm NSB=$T/ns
M=$NSB/migration
mkdir -p "$NM/env/norastock" "$NM/rel-1" "$NSB/env" "$T/bin" "$T/app/apps/api" "$T/app/server/node_modules/.bin" "$T/app/node_modules/.bin"
ln -sfn "$NM/rel-1" "$NM/current" 2>/dev/null || cp -r "$NM/rel-1" "$NM/current"
echo pw > "$NM/env/norastock/export-ro.password"; echo key > "$NM/env/norastock/subject-ref.key"
echo abc123 > "$NSB/current-sha"; echo 'DATABASE_URL=postgresql://stub:stub@localhost/stub' > "$NSB/env/norastock.env"
printf 'org1\norg2\n' > "$T/orgs"
CALLS=$T/calls.log; : > "$CALLS"; export CALLS T

# docker stub: runs the container command string on the host, remapping /migration and /app to the sandbox
cat > "$T/bin/docker" <<'STUB'
#!/usr/bin/env bash
[ "$1" = compose ] || exit 0
cmd=${!#}
cmd=$(printf '%s' "$cmd" | sed -e 's#scripts/migration#scripts/@MIG@#g' -e "s#/migration#$T/ns/migration#g" -e 's#scripts/@MIG@#scripts/migration#g')
cmd=${cmd//cd \/app\/apps\/api/cd $T\/app\/apps\/api}
cmd=${cmd//cd \/app /cd $T\/app }
exec bash -c "$cmd"
STUB
# exporter stub: creates <out-root>/<org>/<runId>/{manifest.json,SHA256SUMS}; refuses an existing run directory
cat > "$T/app/server/node_modules/.bin/tsx" <<'STUB'
#!/usr/bin/env bash
echo "export $*" >> "$CALLS"
while [ $# -gt 0 ]; do case $1 in --organization-id) org=$2; shift;; --out-root) root=$2; shift;; esac; shift; done
id=$(date -u +%Y%m%dT%H%M%S)-$RANDOM$RANDOM
d=$root/$org/$id
[ -e "$d" ] && exit 3
mkdir -p "$d"; echo '{}' > "$d/manifest.json"; echo "sums" > "$d/SHA256SUMS"
sleep 1
STUB
# NoraStock tool stub (scan / import / reconcile)
cat > "$T/app/node_modules/.bin/tsx" <<'STUB'
#!/usr/bin/env bash
echo "ns $*" >> "$CALLS"
for a in "$@"; do case $a in --json-out) :;; esac; done
STUB
# node stub (the real one is a container tool): the manifest hash of the bundle given as the last argument
cat > "$T/bin/node" <<'STUB'
#!/usr/bin/env bash
sha256sum "$T/ns/migration/${!#}/manifest.json" | cut -d' ' -f1 | tr -d '
'
STUB
chmod +x "$T/bin/node" "$T/bin/docker" "$T/app/server/node_modules/.bin/tsx" "$T/app/node_modules/.bin/tsx"
export PATH="$T/bin:$PATH"
# the container commands call ../../node_modules/.bin/tsx relative to apps/api
run() { bash "$SCRIPT" "$@" 2>&1; }

# --- static guarantees
check "migrate.sh has no rm -rf of a bundle directory (comments excluded)" '! grep -vE "^[[:space:]]*#" "$SCRIPT" | grep -qE "rm +-rf +[^ ]*(/migration|bundles)"'
check "bash syntax is valid" 'bash -n "$SCRIPT"'

# --- export twice: nothing is deleted, two run directories, pointer = second
out1=$(run export "$T/orgs"); echo "$out1" | sed 's/^/     /'
first=$(ls -1 "$M/bundles/org1")
echo precious > "$M/bundles/org1/$first/evidence.txt"
out2=$(run export "$T/orgs"); echo "$out2" | sed 's/^/     /'
check "first export reports OK for both orgs" 'echo "$out1" | grep -c "export OK" | grep -qx 2'
check "second export keeps the first bundle and its extra file" '[ -f "$M/bundles/org1/$first/manifest.json" ] && [ "$(cat "$M/bundles/org1/$first/evidence.txt")" = precious ]'
check "two run directories exist for org1" '[ "$(ls -1 "$M/bundles/org1" | wc -l)" = 2 ]'
second=$(ls -1 "$M/bundles/org1" | sort | tail -n 1)
check "the exporter was called with --out-root (never --out)" 'grep "^export " "$CALLS" | grep -q -- "--out-root" && ! grep "^export " "$CALLS" | grep -q -- " --out "'
check "pointer names the second (exported) run" '[ "$(cat "$M/reports/org1/bundles.path")" = "bundles/org1/$second" ]'

# --- later phases use exactly the pointed bundle
: > "$CALLS"; out=$(run dryrun "$T/orgs"); echo "$out" | sed 's/^/     /'
check "dryrun imports the pointed bundle" 'grep "^ns " "$CALLS" | grep -q "scripts/migration/import.ts --bundle $M/bundles/org1/$second "'
check "dryrun never touches the first bundle" '! grep "^ns " "$CALLS" | grep -q "bundles/org1/$first"'
check "export2 writes to its own root and leaves bundles/ alone" 'run export2 "$T/orgs" >/dev/null; [ -f "$M/bundles2/org1/$(ls -1 "$M/bundles2/org1" | head -n 1)/manifest.json" ] && [ "$(ls -1 "$M/bundles/org1" | wc -l)" = 2 ]'

# --- fallback without pointer: latest run directory
rm -f "$M/reports/org1/bundles.path"
: > "$CALLS"; run scan "$T/orgs" >/dev/null
check "without a pointer the lexicographically latest run directory is used" 'grep "^ns " "$CALLS" | grep -q "privacy-scan.ts --bundle $M/bundles/org1/$second "'

# --- missing referenced bundle: REFUSED, importer never invoked for that org, nothing deleted
echo "bundles/org2/does-not-exist" > "$M/reports/org2/bundles.path"
: > "$CALLS"; out=$(run apply "$T/orgs"); echo "$out" | sed 's/^/     /'
check "a missing referenced bundle REFUSES the organization" 'echo "$out" | grep -q "apply REFUSED org2"'
check "the importer was not run for the org with the missing bundle" '! grep "^ns " "$CALLS" | grep -q "org2"'
check "the other organization is still processed" 'grep "^ns " "$CALLS" | grep -q "org1"'
check "org2 real bundle still exists (nothing deleted)" '[ -n "$(ls -1 "$M/bundles/org2")" ]'
# --- no bundle at all
rm -rf "$M/bundles/org2" "$M/reports/org2/bundles.path"
: > "$CALLS"; out=$(run reconcile "$T/orgs")
check "no bundle at all REFUSES (no fallback to another org or root)" 'echo "$out" | grep -q "reconcile REFUSED org2"'

echo; if [ $FAILS -eq 0 ]; then echo "ALL PASSED"; else echo "$FAILS FAILED"; exit 1; fi
