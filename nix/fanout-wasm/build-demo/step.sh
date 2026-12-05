#!/bin/sh
# step.sh LEVEL LEAVES [SALT] — run on a fanout-wasm guest (by claw): build
# what this guest owns at LEVEL of the merge sort in default.nix, next to
# this script. A merge first fetches the one child it did not build, straight
# from the guest that built it (`nix copy --from ssh-ng://<peer>`); its other
# child is already here. The guest evaluates the graph itself, so no .drv
# needs shipping; prints the output path it built.
set -eu
dir=$(dirname "$0")
level=$1
leaves=$2
salt=${3:-scatter}
step="steps.$(hostname).l$level"

fetch=$(nix eval --raw -f "$dir/default.nix" --arg leaves "$leaves" --argstr salt "$salt" "$step.fetch")
if [ -n "$fetch" ]; then
  nix copy --no-check-sigs --from "ssh-ng://root@${fetch%% *}" "${fetch#* }"
fi
nix-build --no-out-link "$dir/default.nix" --arg leaves "$leaves" --argstr salt "$salt" -A "$step.drv"
