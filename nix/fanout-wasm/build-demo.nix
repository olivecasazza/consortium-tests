# The derivation graph build-demo.mjs distributes: a merge sort as Nix
# derivations. `planFile` is the JSON plan build-demo.mjs writes — one entry
# per node, leaves first, every merge naming its two children — so the
# graph and the placement come from one place. `salt` only changes the
# store paths, so separate runs on one fleet never share outputs.
#
# Every leaf writes `perLeaf` pseudo-random numbers (Park–Miller, seeded by
# its plan entry, so the host can compute the whole expected answer), sorted;
# every merge merges its children's sorted lists. Each output also carries
# a `trace`: one line per derivation in its subtree, naming the guest that
# built it, read from /etc/fanout-node at build time. The root's trace is
# therefore the build's full placement, gathered with the result.
#
# Builds run on fanout-wasm's Alpine aarch64 guests with Nix's sandbox off,
# using the guest image's own busybox /bin/sh, awk and sort as the
# toolchain — the guests' fixed toolchain, as fanout64's guests have an
# immutable store. So the graph has no inputs beyond its own derivations,
# and only aarch64-linux machines can build it.
{ planFile, salt }:
let
  plan = builtins.fromJSON (builtins.readFile planFile);

  mk = name: script: env:
    derivation ({
      inherit name salt;
      system = "aarch64-linux";
      builder = "/bin/sh";
      args = [ "-c" script ];
      PATH = "/usr/bin:/bin";
    } // env);

  leafScript = ''
    set -e
    mkdir "$out"
    awk -v x="$seed" -v n="$perLeaf" 'BEGIN { for (i = 0; i < n; i++) { x = (x * 16807) % 2147483647; printf "%d\n", x } }' | sort -n > "$out/sorted"
    printf '%s %s\n' "$name" "$(cat /etc/fanout-node)" > "$out/trace"
  '';

  # A real two-way merge, O(n). Not `sort -m`: busybox's sort has no merge
  # mode and silently re-sorts everything — measured in a guest, 24.2 s for
  # 128k lines against 5.8 s for this, same bytes out.
  mergeScript = ''
    set -e
    mkdir "$out"
    awk -v a="$left/sorted" -v b="$right/sorted" 'BEGIN {
      ra = (getline x < a); rb = (getline y < b)
      while (ra > 0 || rb > 0) {
        if (rb <= 0 || (ra > 0 && x + 0 <= y + 0)) { print x; ra = (getline x < a) }
        else { print y; rb = (getline y < b) }
      }
    }' > "$out/sorted"
    cat "$left/trace" "$right/trace" > "$out/trace"
    printf '%s %s\n' "$name" "$(cat /etc/fanout-node)" >> "$out/trace"
  '';

  node = n:
    if n.kind == "leaf" then
      mk n.name leafScript { seed = toString n.seed; perLeaf = toString plan.perLeaf; }
    else
      mk n.name mergeScript { left = built.${n.left}; right = built.${n.right}; };

  built = builtins.listToAttrs (map (n: { inherit (n) name; value = node n; }) plan.nodes);
in
builtins.mapAttrs (_: d: { drv = d.drvPath; out = d.outPath; }) built
