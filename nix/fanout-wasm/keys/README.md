# TEST-ONLY fixture key

`id_fanout` / `id_fanout.pub` authenticate root logins into the unkernel
swarm's captured guest (`swarm.mjs`'s capture snapshot bakes the public key
into `/root/.ssh/authorized_keys` before every guest is restored from it).

This key opens root shells in a throwaway, in-memory Linux kernel that exists
only for the duration of one harness run and is bridged to 127.0.0.1 on the
machine running the harness. It must never be reused outside this fleet, the
same constraint as `nix/fanout-vms/keys`.
