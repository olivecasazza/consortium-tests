#!/usr/bin/env bash
# build-bench.sh DEMO_DIR [--count N] — one distributed Nix build of
# DEMO_DIR's merge sort (default.nix) across a fresh fanout-wasm fleet, run
# two ways on the same guests, every step a real command:
#
#   hub      Nix's own distributed builds: nix-build with every guest in
#            `builders` and max-jobs 0. Nix's build hook schedules; every
#            input goes out from this host and every output comes back.
#   scatter  consortium's scatter–gather (doc/scatter-gather-build.md, P0):
#            cascade-copy relays the graph's source to every guest
#            peer-to-peer (verified with `cast cascade verify`); then, level
#            by level, claw runs step.sh on the guests that own that level
#            (pinch's stride set wasm[1-N/2^k]) — each evaluates the graph
#            itself, pulls the child it lacks from the guest that built it,
#            and builds; this host gathers only the root.
#
# Checked for both: the root's sorted list against one this host computes
# itself, natively; every derivation built exactly once; for scatter, every
# derivation built on the guest default.nix's `placement` assigns it. Prints
# one JSON report on stdout; exits 1 if any check failed.
set -euo pipefail

demo_src=$1
shift
count=8
while [ $# -gt 0 ]; do
  case $1 in
    --count) count=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
if [ "$count" -lt 2 ] || [ $((count & (count - 1))) -ne 0 ]; then
  echo "--count must be a power of two >= 2 (each merge level is one stride set)" >&2
  exit 2
fi

fleet=$(mktemp -d)
log=$fleet/fleet.log
fanout-wasm-build-fleet --count "$count" --out-dir "$fleet" 2>"$log" &
fleet_pid=$!
cleanup() {
  kill "$fleet_pid" 2>/dev/null || true
  wait "$fleet_pid" 2>/dev/null || true
  chmod -R u+w "$fleet" 2>/dev/null || true
  rm -rf "$fleet"
}
trap cleanup EXIT
until grep -q '^fleet up' "$log"; do
  if ! kill -0 "$fleet_pid" 2>/dev/null; then cat "$log" >&2; exit 1; fi
  sleep 1
done
# shellcheck source=/dev/null
. "$fleet/env"

demo=$fleet/build-demo
cp -r "$demo_src" "$demo"
chmod -R u+w "$demo"
now() { date +%s.%N; }
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.3f", b - a }'; }
outs() { nix eval --json -f "$demo" --arg leaves "$count" --argstr salt "$1" nodes --apply 'builtins.mapAttrs (n: d: d.outPath)' | jq -r '.[]'; }

# The answer, computed here and natively: every leaf's Park–Miller numbers, sorted.
expected=$(awk -v leaves="$count" -v n=2000 'BEGIN { for (s = 1; s <= leaves; s++) { x = s; for (i = 0; i < n; i++) { x = (x * 16807) % 2147483647; printf "%d\n", x } } }' | sort -n | sha256sum | cut -d' ' -f1)

failures=()
# check MODE SALT: the gathered root against the answer, and its trace.
check() {
  local mode=$1 salt=$2 root dups
  root=$NIX_REMOTE$(nix eval --raw -f "$demo" --arg leaves "$count" --argstr salt "$salt" root.outPath)
  [ "$(sha256sum < "$root/sorted" | cut -d' ' -f1)" = "$expected" ] || failures+=("$mode: root's sorted list differs from the host's")
  dups=$(cut -d' ' -f2 "$root/trace" | sort | uniq -d | tr '\n' ' ')
  [ -z "$dups" ] || failures+=("$mode: built more than once: $dups")
  [ "$(wc -l < "$root/trace")" -eq $((2 * count - 1)) ] || failures+=("$mode: trace has $(wc -l < "$root/trace") lines, want $((2 * count - 1))")
  if [ "$mode" = scatter ] && ! diff -q <(sort "$root/trace") <(nix eval --raw -f "$demo" --arg leaves "$count" --argstr salt "$salt" placement | sort) >/dev/null; then
    failures+=("scatter: built somewhere other than its planned guest")
  fi
  guests_used=$(cut -d: -f1 "$root/trace" | sort -u | wc -l)
  landed=0 landed_bytes=0
  while read -r p; do
    if [ -e "$NIX_REMOTE$p" ]; then landed=$((landed + 1)); landed_bytes=$((landed_bytes + $(du -sb "$NIX_REMOTE$p" | cut -f1))); fi
  done < <(outs "$salt")
}

cast -c "$fleet/fleet.json" health > "$fleet/health.out"
healthy=$(grep -c '^  \[ok\]' "$fleet/health.out" || true)
[ "$healthy" -eq "$count" ] || failures+=("cast health: $healthy of $count builders ok")

# hub: Nix's own scheduler. Its stderr names every dispatch; timestamp each.
salt=hub-$$
t0=$(now)
nix-build "$demo" -A root --arg leaves "$count" --argstr salt "$salt" --no-out-link \
  --max-jobs 0 --builders "@$fleet/machines" \
  2> >(while IFS= read -r line; do printf '%s %s\n' "$(now)" "$line"; done > "$fleet/hub.log") >/dev/null
t1=$(now)
hub_s=$(elapsed "$t0" "$t1")
check hub "$salt"
hub_guests=$guests_used hub_landed=$landed hub_bytes=$landed_bytes
hub_gap=$(grep "building '.*' on '" "$fleet/hub.log" | awk 'NR > 1 { print $1 - prev } { prev = $1 }' | sort -n | awk '{ a[NR] = $1 } END { printf "%.3f", NR ? a[int((NR + 1) / 2)] : 0 }')

# scatter: consortium.
salt=scatter-$$
t0=$(now)
src=$(nix-store --add "$demo")
cascade-copy "$src" --inventory "$fleet/inventory.toml" --no-watch --format jsonl > "$fleet/cascade.jsonl"
t_ship=$(now)
cast cascade verify "$fleet/cascade.jsonl" --fanout 2 --nodes $((count + 1)) > "$fleet/cascade-verify.json" \
  || failures+=("scatter: cast cascade verify rejected the source relay")
level=0
step=$count
while [ "$step" -ge 1 ]; do
  stride=$((count / step))
  claw -w "wasm[1-$count/$stride]" -f "$count" -S -q -- sh "$src/step.sh" "$level" "$count" "$salt" \
    || failures+=("scatter: level $level failed on some of wasm[1-$count/$stride]")
  level=$((level + 1))
  step=$((step / 2))
done
t_built=$(now)
nix copy --no-check-sigs --from ssh-ng://root@wasm1 "$(nix eval --raw -f "$demo" --arg leaves "$count" --argstr salt "$salt" root.outPath)"
t1=$(now)
scatter_s=$(elapsed "$t0" "$t1")
check scatter "$salt"

jq -n \
  --argjson count "$count" \
  --argjson load "$(cut -d' ' -f1 /proc/loadavg)" \
  --argjson hub_s "$hub_s" --argjson hub_gap "$hub_gap" --argjson hub_guests "$hub_guests" \
  --argjson hub_landed "$hub_landed" --argjson hub_bytes "$hub_bytes" \
  --argjson scatter_s "$scatter_s" --argjson ship_s "$(elapsed "$t0" "$t_ship")" \
  --argjson build_s "$(elapsed "$t_ship" "$t_built")" --argjson gather_s "$(elapsed "$t_built" "$t1")" \
  --argjson sc_guests "$guests_used" --argjson sc_landed "$landed" --argjson sc_bytes "$landed_bytes" \
  --arg fleet_up "$(grep '^fleet up' "$log")" \
  --argjson failures "$(printf '%s\n' "${failures[@]+"${failures[@]}"}" | jq -R . | jq -s 'map(select(. != ""))')" \
  '{count: $count, derivations: (2 * $count - 1), host_load_1m: $load, fleet: $fleet_up,
    hub: {makespan_s: $hub_s, dispatch_gap_s_median: $hub_gap, guests_used: $hub_guests, outputs_on_host: $hub_landed, output_bytes_on_host: $hub_bytes},
    scatter: {makespan_s: $scatter_s, ship_s: $ship_s, build_s: $build_s, gather_s: $gather_s, guests_used: $sc_guests, outputs_on_host: $sc_landed, output_bytes_on_host: $sc_bytes},
    status: (if ($failures | length) == 0 then "ok" else "build_verification_failed" end), failures: $failures}'
[ ${#failures[@]} -eq 0 ]
