# `nix run .#refresh-hashes`: rewrites ./deps-hashes.nix after a change to bun.lock or a manifest (REQ-456).
#
# For each target system it builds ./deps.nix with `target` set and no hash. Nix then refuses the output and
# prints the hash it got; that hash is the target's. The install is the same on any machine, so one machine
# computes all three. The build reads the checkout's flake (tracked files only: `git add` a new manifest
# first) and the flake's pinned nixpkgs and bun. A build that fails for another reason, with no "got:" line,
# fails the command and leaves the file unchanged.
{ pkgs }:
pkgs.writeShellApplication {
  name = "refresh-hashes";
  # `nix` is the caller's own, so the command talks to the caller's daemon with its settings.
  # The text writes Nix code and Markdown backticks in single quotes on purpose.
  excludeShellChecks = [ "SC2016" ];
  runtimeInputs = [ pkgs.git pkgs.gnused pkgs.gnugrep pkgs.coreutils ];
  text = ''
    root=$(git rev-parse --show-toplevel)
    file="$root/nix/deps-hashes.nix"
    host=$(nix eval --raw --impure --expr builtins.currentSystem)
    targets=(aarch64-darwin aarch64-linux x86_64-linux)
    declare -A got
    for target in "''${targets[@]}"; do
      echo "refresh-hashes: building the dependencies for $target on $host ..." >&2
      log=$(mktemp)
      if nix build --no-link --impure --print-build-logs --argstr root "$root" --argstr target "$target" --expr '
        { root, target }:
        let
          flake = builtins.getFlake "git+file://''${root}";
          system = builtins.currentSystem;
        in
        import "''${flake}/nix/deps.nix" {
          pkgs = flake.inputs.nixpkgs.legacyPackages.''${system};
          bun = flake.packages.''${system}.bun;
          # A path value, as `./.` is in flake.nix: lib.fileset takes paths only.
          src = /. + builtins.unsafeDiscardStringContext flake.outPath;
          hashes = { };
          inherit target;
        }
      ' >"$log" 2>&1; then
        cat "$log" >&2
        echo "refresh-hashes: the build for $target succeeded without a hash; expected a hash mismatch" >&2
        exit 1
      fi
      hash=$(sed -n 's/^[[:space:]]*got:[[:space:]]*\(sha256-[A-Za-z0-9+/=]*\).*/\1/p' "$log" | tail -n 1)
      if [ -z "$hash" ]; then
        cat "$log" >&2
        echo "refresh-hashes: the build for $target failed for a reason other than the hash (log above)" >&2
        exit 1
      fi
      rm -f "$log"
      echo "refresh-hashes: $target $hash" >&2
      got[$target]=$hash
    done
    {
      cat <<'HEADER'
    # The hash of ./deps.nix's output, per target system: bun installs only the optional dependencies of its platform.
    #
    # After a change to bun.lock or a manifest, every hash changes. Run `nix run .#refresh-hashes` from the repository
    # root: it builds ./deps.nix for each system with `target` set (the install is the same on any machine) and writes
    # the hashes it prints back into this file.
    #
    # A hash computed with `target` on another system is proven on its own system only when
    # `checks.<system>.node-modules` builds there (`nix flake check` on that system): the forge's runner proves
    # x86_64-linux on every push; aarch64-darwin and aarch64-linux are proven on a developer's machine or in a
    # sandboxed nixos/nix container. Until then a stale or wrong hash shows only as that red check.
    {
    HEADER
      for target in "''${targets[@]}"; do
        printf '  # Computed by `nix run .#refresh-hashes` on %s, with `target` set.\n' "$host"
        printf '  %s = "%s";\n' "$target" "''${got[$target]}"
      done
      echo '}'
    } >"$file.new"
    mv "$file.new" "$file"
    echo "refresh-hashes: wrote $file" >&2
  '';
}
