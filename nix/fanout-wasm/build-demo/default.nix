# A merge sort as a Nix derivation graph, for distributing across the
# fanout-wasm fleet (doc/fanout-wasm.md, "Distributed Nix builds").
#
#   leaves   number of leaf derivations, one per guest (wasm1..wasm<leaves>)
#   perLeaf  numbers each leaf generates (Park–Miller, seeded by its index,
#            so the answer can be computed independently)
#   salt     changes every store path, so separate runs share no outputs
#
# Every leaf writes its numbers, sorted; every merge merges its children's
# sorted lists. Each output also carries a `trace` of `<guest>: <derivation>`
# lines — one per derivation in its subtree, naming the machine that built
# it — so the root's trace is the build's whole placement, in molt's input
# format.
#
# Builds run on fanout-wasm's Alpine aarch64 guests with Nix's sandbox off,
# using the guest image's busybox /bin/sh, awk and sort as the toolchain, so
# the graph has no inputs but itself and only aarch64-linux machines can
# build it.
#
# `steps.<guest>.l<k>` is the scatter–gather placement (consortium's
# doc/scatter-gather-build.md, P0 with subtree partitioning): leaf i on
# wasm<i+1>; every merge on the guest that built its left child, so it
# fetches only its right child, from the guest that built that. step.sh reads
# it on each guest; `placement` is the same thing as trace lines, to check a
# run's trace against.
{ leaves, perLeaf ? 2000, salt ? "scatter" }:
assert leaves >= 2;
let
  inherit (builtins) genList length elemAt head filter listToAttrs map concatMap foldl' toString;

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
    printf '%s: %s\n' "$(hostname)" "$name" > "$out/trace"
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
    printf '%s: %s\n' "$(hostname)" "$name" >> "$out/trace"
  '';

  guestName = i: "wasm${toString (i + 1)}";

  leaf = i: rec {
    name = "leaf-${toString i}";
    level = 0;
    guest = i;
    fetch = null;
    drv = mk name leafScript { seed = toString (i + 1); perLeaf = toString perLeaf; };
  };

  merge = k: m: l: r: rec {
    name = "merge-${toString k}-${toString m}";
    level = k;
    guest = l.guest;
    fetch = r;
    drv = mk name mergeScript { left = l.drv; right = r.drv; };
  };

  # One level up: pair neighbours into merges; an odd one out moves up as is.
  up = k: level:
    genList
      (m: if 2 * m + 1 < length level then merge k m (elemAt level (2 * m)) (elemAt level (2 * m + 1)) else elemAt level (2 * m))
      ((length level + 1) / 2);

  grow = k: level: all:
    if length level == 1 then { root = head level; inherit all; }
    else
      let next = up k level;
      in grow (k + 1) next (all ++ filter (n: n.level == k) next);

  leafNodes = genList leaf leaves;
  tree = grow 1 leafNodes leafNodes;

  traceLine = n: "${guestName n.guest}: ${n.name}";
in
{
  root = tree.root.drv;

  nodes = listToAttrs (map (n: { inherit (n) name; value = n.drv; }) tree.all);

  steps = foldl'
    (acc: n: acc // {
      ${guestName n.guest} = (acc.${guestName n.guest} or { }) // {
        "l${toString n.level}" = {
          inherit (n) drv;
          fetch = if n.fetch == null then "" else "${guestName n.fetch.guest} ${n.fetch.drv.outPath}";
        };
      };
    })
    { }
    tree.all;

  placement = builtins.concatStringsSep "\n" (map traceLine tree.all) + "\n";
}
