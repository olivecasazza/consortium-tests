{
  description = "consortium-tests — test infrastructure for consortium";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    hydra-src = {
      url = "github:olivecasazza/hydra/4060fb888f85b3c273ac56cae665e7c99e99fe1c";
      flake = false;
    };

    # Declarative NixOS microVMs for the 64-node fanout64 benchmark. This repo
    # owns the fleet; `consortium` supplies the CLI that runs inside each guest
    # and the Rust library that parses the cascade.
    microvm-nix = {
      url = "github:astro/microvm.nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # The guest image embeds `consortium-cli` (for `cascade-copy`) and
    # exercises `consortium-nix` SSH-port parsing, so it needs the package
    # built for the GUEST system, not a path dependency. Pinned to ff291e7b
    # on master: the relay-source SSH-port fix ("keep a port in a fleet
    # address off the ssh hostname", PR #23) is in, so relay sources are
    # addressed as root@10.0.2.2:<port> and every guest-sourced hop lands;
    # and claw's output gathering matches ClusterShell (PR #46 — before it,
    # `claw -b` over SSH printed a blank line after every line of output).
    # The same rev supplies the HOST-side verifier, `cast cascade verify`,
    # which the harness's relay check delegates to — one rev for the guest
    # emitter and the host judge, so the two cannot drift apart on the wire
    # format.
    consortium = {
      # HTTPS, not SSH: Nix Checks runs on a GitHub-hosted runner that holds no
      # key for this host, and the repo is public, so the fetch must not need
      # one. The ref/rev pin is what matters; the transport is incidental.
      url = "git+https://github.com/olivecasazza/consortium?ref=master&rev=ff291e7b111311f98f1d56144b07f47f01374d18";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # Claude Code plugin marketplace of hand-crafted agent skills, vendored at
    # an exact rev: the catalog is part of the dev environment, so it has to be
    # reproducible rather than "whatever main happens to be today". HTTPS, not
    # SSH, for the same reason as `consortium` — Nix Checks runs on a
    # GitHub-hosted runner that holds no key for this host. This repo has no
    # flake.nix of its own, so the input contributes a source tree only and has
    # no nixpkgs input to follow.
    context-engineering-kit = {
      url = "git+https://github.com/NeoLabHQ/context-engineering-kit?rev=23e2428e809d77717f8acc9659c374a3a1fcb93e";
      # No flake.nix upstream: the catalog is consumed as a plain source tree.
      flake = false;
    };

  };

  outputs =
    inputs@{
      nixpkgs,
      consortium,
      context-engineering-kit,
      hydra-src,
      ...
    }:
    let
      inherit (nixpkgs) lib;
      ci = import (hydra-src + "/lib/ci.nix") { inherit lib; };
      supportedSystems = [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];

      perSystem =
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          python = pkgs.python3;

          # Interpreter for the dev shell: the parity suite's pytest
          # dependencies, which the repo's broken `.venv` no longer provides.
          pythonEnv = pkgs.python312.withPackages (ps: [
            ps.pytest
            ps.pytest-timeout
            ps.pytest-xdist
            ps.pyyaml
          ]);

          # The guest is aarch64-linux on an aarch64-darwin host (HVF) and
          # x86_64-linux otherwise. The CLI must match the GUEST system.
          guestSystem = if system == "aarch64-darwin" then "aarch64-linux" else "x86_64-linux";

          # consortium's own suite runs in its CI; its checkPhase has a
          # BrokenPipe race (molt_tests::test_010_axis_edge_cases) that
          # otherwise fails guest builds nondeterministically.
          consortiumCli = consortium.packages.${guestSystem}.consortium-cli.overrideAttrs {
            doCheck = false;
          };

          # The HOST-side half of the relay check: bench.py shells out to
          # `cast cascade verify`, so the wrapper and the launcher-test
          # sandbox both need this HOST-system build on PATH. Guest system on
          # darwin, host system here — same package, different platform.
          consortiumHostCli = consortium.packages.${system}.consortium-cli.overrideAttrs {
            doCheck = false;
          };

          fanout = import ./nix/fanout-vms {
            inherit inputs;
            hostSystem = system;
            inherit consortiumCli;
          };

          fanout64 = pkgs.writeShellApplication {
            name = "fanout64";
            runtimeInputs = [
              pkgs.nix
              pkgs.openssh
              python
              fanout.runner
              fanout.defaultPayload
              consortiumHostCli
            ];
            meta.description = "Launch N independent microVMs and benchmark log2 Nix closure distribution";
            text = ''
              exec ${python}/bin/python3 ${./nix/fanout-vms/bench.py} \
                --runner ${lib.getExe fanout.runner} \
                --restore-runner ${lib.getExe' fanout.runner "microvm-restore"} \
                --guest-mem-mib ${toString fanout.guestMemMiB} \
                --ssh-key ${./nix/fanout-vms/keys/id_fanout} \
                --store-path ${fanout.defaultPayload} \
                --expect-stdout 'Hello, world!\n' \
                --ready-probe-binary ${fanout.probeBinary} \
                "$@"
            '';
          };

          # A second, software-only fanout fleet: N aarch64 Linux guests
          # booted by unkernel (github.com/pithings/unkernel) as in-process
          # wasm instances — no QEMU, no KVM/HVF, no VM-capable host at all.
          # It does not replace fanout64 (see doc/fanout-wasm.md for what
          # each is for): it needs no /nix store on disk and no store/disk
          # volumes, so it carries no Nix closure and benchmarks nothing
          # about closure distribution. What it buys is a fanout target
          # that runs anywhere Node runs, including a plain container with
          # no nested virtualization.
          #
          # npm fetches `unkernel` from the registry; `fanoutWasmDeps` below
          # does that once, in the Nix sandbox, as a normal fixed-output
          # derivation (hash-pinned by `npmDepsHash`, same as any other
          # fetched input in this flake) — so the app's own script never
          # runs `npm install`. The rest of what a guest needs comes from
          # Nix too (`unkernelAlpine`, `wasmSshSeed`, `wasmStoreSeed`), so
          # no driver touches the network and the build demo is a `check`.
          fanoutWasmDeps = pkgs.buildNpmPackage {
            pname = "consortium-fanout-wasm-deps";
            version = "0.0.0";
            src = ./nix/fanout-wasm;
            npmDepsHash = "sha256-CgTPQYjn0+nvA0I1Cf3YIE9D6x8AmVdh2qtxZ9eP8Gs=";
            dontNpmBuild = true;
            installPhase = ''
              mkdir -p "$out"
              cp -r node_modules "$out"/node_modules
            '';
          };

          # unkernel's Alpine image, pinned to the sha256 unkernel's own
          # distros.json lists for the release matching the unkernel version
          # in package-lock.json (0.3.0-261130-3ef745b). The drivers take it
          # as a path, so unkernel never downloads it.
          unkernelAlpine = pkgs.fetchurl {
            url = "https://github.com/pithings/unkernel/releases/download/v0.3.0-261130-3ef745b/alpine.erofs";
            sha256 = "b7f5c84d35dbcb999a8b59e57928fc3411e5f153d7cbf8422dd8efee60da15af";
          };

          # What a guest runs beyond the base image (seed.mjs): static
          # aarch64 tools, streamed into the capture guest at their real
          # /nix/store path. Static, so they need nothing from the image.
          # Nix comes from the binary cache (Hydra builds nixStatic for
          # aarch64-linux natively); OpenSSH is cross-built here, because the
          # cache has no static aarch64 OpenSSH and buildbot's builders are
          # x86_64-linux.
          #
          # Only the binaries a guest runs, stripped, with their store
          # references nuked: the packages' whole closures were 67 MB (ssh)
          # and 118 MB (ssh + Nix), which every store guest's disk clone and
          # every swarm guest's memory would carry. A nuked reference is a
          # compiled-in default path that no longer resolves — sshd's helper
          # paths, which sshd_config's SshdSessionPath/SshdAuthPath replace
          # (seed.mjs), and Nix's own bin dir and CA bundle, which a guest
          # building with its builders off and copying over ssh-ng never uses.
          wasmGuestNix = nixpkgs.legacyPackages.aarch64-linux.nixStatic;
          wasmGuestOpenssh = pkgs.pkgsCross.aarch64-multiplatform-musl.pkgsStatic.openssh;
          mkWasmSeed =
            name: withNix:
            let
              seed =
                pkgs.runCommand "fanout-wasm-${name}-seed"
                  {
                    nativeBuildInputs = [
                      pkgs.pkgsCross.aarch64-multiplatform-musl.buildPackages.binutils
                      pkgs.nukeReferences
                    ];
                  }
                  ''
                    mkdir -p $out/bin $out/libexec
                    cp ${wasmGuestOpenssh}/bin/{ssh,sshd,ssh-keygen} $out/bin/
                    cp ${wasmGuestOpenssh}/libexec/{sshd-session,sshd-auth} $out/libexec/
                    ${lib.optionalString withNix ''
                      cp ${wasmGuestNix}/bin/nix $out/bin/
                      for l in nix-store nix-build nix-instantiate nix-daemon; do ln -s nix $out/bin/$l; done
                    ''}
                    chmod u+w $out/bin/* $out/libexec/*
                    for f in $out/bin/* $out/libexec/*; do
                      if [ ! -L "$f" ]; then
                        aarch64-unknown-linux-musl-strip "$f"
                        nuke-refs "$f"
                      fi
                    done
                  '';
              closure = pkgs.closureInfo { rootPaths = [ seed ]; };
            in
            "--seed ${seed} --seed-closure ${closure}";
          wasmSshSeed = mkWasmSeed "ssh" false;
          wasmStoreSeed = mkWasmSeed "store" true;

          # One of nix/fanout-wasm's node drivers, run from a writable copy
          # of the directory next to its node_modules. Not `exec node`: an
          # exec'd shell never runs its EXIT trap, and the copy leaked on
          # every run until this replaced it. Node runs as a child instead,
          # its exit status is the app's, and a signal to the app reaches it
          # (a resident fleet shuts down on SIGTERM).
          fanoutWasmNodeApp =
            { name, script, description, runtimeInputs, args ? "" }:
            pkgs.writeShellApplication {
              inherit name runtimeInputs;
              meta.description = description;
              text = ''
                workdir=$(mktemp -d)
                child=
                # Cleanup ignores INT/TERM: a process-group kill reaches this
                # shell and its caller, whose own cleanup TERMs it again, and
                # a trapped signal here would `exit` before the rm. Under
                # writeShellApplication's `set -e`, a failing command would
                # also abort the trap before the rm and become the exit
                # status; the child has usually exited already.
                trap 'trap "" INT TERM; if [ -n "$child" ]; then kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi; rm -rf "$workdir"' EXIT
                trap 'exit 130' INT
                trap 'exit 143' TERM
                cp -r ${./nix/fanout-wasm}/. "$workdir"/
                cp -r ${fanoutWasmDeps}/node_modules "$workdir"/node_modules
                chmod -R u+w "$workdir"
                cd "$workdir"
                node ${script} ${args} "$@" &
                child=$!
                wait "$child"
              '';
            };

          fanoutWasm = fanoutWasmNodeApp {
            name = "fanout-wasm";
            script = "swarm.mjs";
            args = "--distro ${unkernelAlpine} ${wasmSshSeed}";
            runtimeInputs = [
              pkgs.nodejs_24
              pkgs.coreutils
              pkgs.gnutar
              pkgs.openssh
              consortiumHostCli
            ];
            description = "Launch N unkernel wasm microVMs and verify SSH fanout into them";
          };

          # fanout64's closure-distribution benchmark on the fanout-wasm
          # fleet: a real store path relayed log2-fanout with fanout64's own
          # per-hop command (`nix copy --no-check-sigs --to ssh-ng://...`),
          # into each guest's Nix store on a real ext4 disk (unkernel's
          # FileDisk). The guests are Alpine/musl aarch64 whatever the host,
          # so the payload is the static aarch64 `hello` from the binary
          # cache, not fanout64's glibc one. See
          # nix/fanout-wasm/closure-bench.mjs's header for the full design.
          wasmClosurePayload = nixpkgs.legacyPackages.aarch64-linux.pkgsStatic.hello;
          fanoutWasmClosure = fanoutWasmNodeApp {
            name = "fanout-wasm-closure";
            script = "closure-bench.mjs";
            args = "--distro ${unkernelAlpine} ${wasmStoreSeed} --store-path ${wasmClosurePayload} --expect-stdout 'Hello, world!\\n'";
            runtimeInputs = [
              pkgs.nodejs_24
              pkgs.coreutils
              pkgs.e2fsprogs
              pkgs.gnutar
              pkgs.nix
              pkgs.openssh
            ];
            description = "Relay a real Nix store path log2-fanout across unkernel wasm microVMs with nix copy over ssh-ng";
          };

          # A distributed Nix build across the fanout-wasm fleet, driven by
          # consortium. `fanout-wasm-build-fleet` only hosts the guests (the
          # wasm instances need a Node process) and writes the ssh_config,
          # machines file, cascade inventory and fleet.json consortium's
          # tools use; `fanout-wasm-build` benchmarks it: the same graph
          # built by Nix's own `builders` and by consortium's scatter-gather
          # spec P0 (cascade-copy, claw per level, guest-to-guest nix copy).
          # See doc/fanout-wasm.md, "Distributed Nix builds".
          fanoutWasmBuildFleet = fanoutWasmNodeApp {
            name = "fanout-wasm-build-fleet";
            script = "build-fleet.mjs";
            args = "--distro ${unkernelAlpine} ${wasmStoreSeed}";
            runtimeInputs = [
              pkgs.nodejs_24
              pkgs.coreutils
              pkgs.e2fsprogs
              pkgs.gnutar
              pkgs.openssh
            ];
            description = "Keep N unkernel wasm microVMs with Nix stores up for consortium to build on";
          };
          fanoutWasmBuild = pkgs.writeShellApplication {
            name = "fanout-wasm-build";
            runtimeInputs = [
              fanoutWasmBuildFleet
              consortiumHostCli
              pkgs.coreutils
              pkgs.gawk
              pkgs.gnugrep
              pkgs.jq
              pkgs.nix
              pkgs.openssh
            ];
            meta.description = "Distributed Nix build across unkernel wasm microVMs: Nix's own builders vs consortium scatter-gather";
            text = ''
              exec bash ${./nix/fanout-wasm/build-bench.sh} ${./nix/fanout-wasm/build-demo} "$@"
            '';
          };
          # Skill catalog harvested from the pinned context-engineering-kit.
          # `$out` is a directory of skill directories whose names equal their
          # SKILL.md `name:` frontmatter value (never the source directory
          # name), each holding SKILL.md plus its `agents assets examples
          # references scripts tests` resource dirs — the same layout
          # consortium's `packages.skills` produces, so a consumer merging the
          # two catalogs sees one shape. The `test -n` guard fails the build
          # rather than silently shipping a skill under the literal name "".
          skills = pkgs.runCommand "context-engineering-skills" { nativeBuildInputs = [ pkgs.findutils ]; } ''
            mkdir -p $out
            for skill_file in ${context-engineering-kit}/plugins/*/skills/*/SKILL.md; do
              source_dir="$(dirname "$skill_file")"
              skill_name="$(sed -n 's/^name:[[:space:]]*//p' "$skill_file" | head -n1)"
              test -n "$skill_name"
              destination="$out/$skill_name"
              mkdir -p "$destination"
              find "$source_dir" -maxdepth 1 -type f -exec cp {} "$destination/" \;
              for resource in agents assets examples references scripts tests; do
                if test -d "$source_dir/$resource"; then
                  cp -rL "$source_dir/$resource" "$destination/$resource"
                fi
              done
            done
          '';

        in
        {

          packages = {
            inherit fanout64 fanoutWasm fanoutWasmDeps fanoutWasmClosure fanoutWasmBuildFleet fanoutWasmBuild skills;
            fanout64-guest = fanout.runner;
          };

          apps.fanout64 = {
            type = "app";
            program = lib.getExe fanout64;
            meta.description = "Launch N independent microVMs and benchmark log2 Nix closure distribution";
          };

          apps.fanout-wasm = {
            type = "app";
            program = lib.getExe fanoutWasm;
            meta.description = "Launch N unkernel wasm microVMs and verify SSH fanout into them";
          };

          apps.fanout-wasm-closure = {
            type = "app";
            program = lib.getExe fanoutWasmClosure;
            meta.description = "Relay a real Nix store path log2-fanout across unkernel wasm microVMs with nix copy over ssh-ng";
          };

          apps.fanout-wasm-build-fleet = {
            type = "app";
            program = lib.getExe fanoutWasmBuildFleet;
            meta.description = "Keep N unkernel wasm microVMs with Nix stores up for consortium to build on";
          };

          apps.fanout-wasm-build = {
            type = "app";
            program = lib.getExe fanoutWasmBuild;
            meta.description = "Distributed Nix build across unkernel wasm microVMs: Nix's own builders vs consortium scatter-gather";
          };

          # Launcher safety tests. The benchmark itself needs KVM, but its
          # port-reservation and cleanup logic is pure Python and must not
          # regress unnoticed — a TIME_WAIT regression once made a second
          # consecutive 64-node run fail to bind its HTTP host ports.
          #
          # openssh is not optional here: the tests build real ssh command
          # lines, and host_ssh_command resolves the binary eagerly via
          # shutil.which. Without it the sandbox raises "ssh is not on PATH"
          # and three tests fail on the environment rather than on anything
          # they assert.
          #
          # The same logic pins the relay verifier: the relay-check oracle in
          # test_cascade_relay.py runs every synthetic stream through the real
          # `cast cascade verify`, so a sandbox without it would fail (never
          # skip) every relay-check test on a missing binary rather than on
          # anything it asserts.
          checks.fanout-bench-test =
            pkgs.runCommand "consortium-fanout-bench-test"
              {
                nativeBuildInputs = [
                  python
                  pkgs.openssh
                  consortiumHostCli
                ];
              }
              ''
                export PYTHONDONTWRITEBYTECODE=1
                # Keep the nix/fanout-vms nesting and ship the root flake. The
                # platform-agreement tests read supportedSystems from
                # Path(__file__).parents[2]/flake.nix; flattening the copy put
                # that path outside the sandbox, so the check failed on a file
                # it had never been given.
                mkdir -p nix
                cp -r ${./nix/fanout-vms} nix/fanout-vms
                cp ${./flake.nix} flake.nix
                chmod -R u+w nix flake.nix
                python -m unittest discover -s nix/fanout-vms -p 'test_*.py' -v
                touch $out
              '';
          # CI helper scripts (.github/scripts): the PR review gate's pure
          # logic — items derivation and plan shape validation — is unit
          # tested here so a review-gate regression cannot land unnoticed.
          checks.ci-scripts-test =
            pkgs.runCommand "consortium-ci-scripts-test"
              {
                nativeBuildInputs = [ python ];
              }
              ''
                export PYTHONDONTWRITEBYTECODE=1
                cp -r ${./.github/scripts} ci-scripts
                chmod -R u+w ci-scripts
                python -m unittest discover -s ci-scripts/tests -p 'test_*.py' -v
                touch $out
              '';
          # consortium on a real multi-node fleet, no KVM needed: 8 wasm
          # guests with Nix stores and sshd, then cast health, Nix's own
          # remote builders, and consortium's scatter-gather build
          # (cascade-copy, claw per level over pinch stride sets, guest to
          # guest nix copy), each checked (doc/fanout-wasm.md, "Distributed
          # Nix builds"). Hermetic: every input is pinned by this flake, and
          # the guests' only network is loopback inside the sandbox.
          checks.fanout-wasm-build =
            pkgs.runCommand "consortium-fanout-wasm-build-check"
              {
                nativeBuildInputs = [ fanoutWasmBuild ];
              }
              ''
                export HOME=$TMPDIR
                fanout-wasm-build --count 8 > report.json
                cp report.json $out
              '';
          devShells.default = pkgs.mkShell {
            # The parity suite is pytest against the vendored oracle in `lib/`,
            # and the integration layer is cargo against the sibling consortium
            # checkout. This repo's own `.venv` is not usable as a baseline
            # (it points at an interpreter that no longer exists), so the
            # shellHook below puts a working interpreter on PATH.
            packages = [
              pkgs.cargo
              pkgs.rustc
              pkgs.maturin
              pkgs.nix
              # The relay-check tests shell out to the real verifier; without
              # it they fail (never skip) on the missing binary.
              consortiumHostCli
            ];

            shellHook = ''
              # The Python environment is put on PATH rather than passed in
              # `packages`: a PythonEnvironment is a spliced package, and this
              # nixpkgs' nativeBuildInputs dependency check rejects it outright
              # ("Dependency is not of a valid type"). `inputsFrom` takes it
              # but never puts its bin/ on PATH, so pytest stays unimportable.
              export PATH="${pythonEnv}/bin:$PATH"

              # The vendored catalog is consumed straight out of the store:
              # every $out/<name> is symlinked into this repo's own agent skills
              # directory, .agents/skills, which is where the committed
              # upstream-sync-watch skill already lives — so an agent working
              # here discovers them without a second, global catalog. Links,
              # not copies: the pinned rev stays the single source of truth and
              # re-entering the shell re-points them after a rebuild. A real
              # directory squatting on a skill name is left alone, not clobbered.
              if test -f "$PWD/pyproject.toml" && test -d "$PWD/tests"; then
                skill_dir="$PWD/.agents/skills"
                mkdir -p "$skill_dir"
                linked=0
                for skill in ${skills}/*; do
                  test -d "$skill" || continue
                  name="$(basename "$skill")"
                  target="$skill_dir/$name"
                  if test -L "$target"; then
                    ln -sfn "$skill" "$target"
                  elif test -e "$target"; then
                    echo "  $name: $target exists and is not a symlink, left alone" >&2
                    continue
                  else
                    ln -s "$skill" "$target"
                  fi
                  linked=$((linked + 1))
                done

                echo ""
                echo "  consortium-tests dev shell"
                echo "  ─────────────────────────────────────────"
                echo "  $linked vendored skills linked into .agents/skills"
                echo "  python -m pytest tests/  — upstream parity suite (oracle: PYTHONPATH=lib)"
                echo "  cargo test -p consortium-integration-tests --features docker-tests"
                echo "                            — Docker integration layer"
                echo ""
              else
                echo "  nix develop: not in the consortium-tests checkout, skill links skipped" >&2
              fi
            '';
          };

        };

      forEach = attr: lib.genAttrs supportedSystems (system: (perSystem system).${attr});
      ciOutputs = ci.mkOutputs {
        systems = supportedSystems;
        packageSystems = supportedSystems;
        checkSystems = [ "x86_64-linux" ];
        # The live Hydra artifact pool is x86_64-linux only. Keep package
        # outputs multi-arch for public consumers; only Hydra scheduling is
        # narrowed to workers that actually exist.
        hydraSystems = [ "x86_64-linux" ];
        buildFor = perSystem;
      };
    in
    {
      inherit (ciOutputs) packages checks hydraJobs;
      devShells = forEach "devShells";
      apps = forEach "apps";
    };
}
