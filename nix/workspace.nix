# The workspace that the checks and the packages run on: the source tree with the pinned dependencies of
# ./deps.nix copied in at their paths (AD-25, INV-28). Both build from the same `node-modules` output, with no
# network. The dependencies are copied, never linked into the store: tools write into node_modules.
{
  pkgs,
  bun,
  node-modules,
}:
let
  inherit (pkgs) lib;
  inherit (pkgs.stdenv.hostPlatform) isLinux;

  # `node` is bun. The sandbox has neither node nor /usr/bin/env, and the `.bin` scripts of the dependencies
  # start with `#!/usr/bin/env node`; their shebangs are pointed at this one.
  node = pkgs.runCommand "node-is-bun-${bun.version}" { } ''
    mkdir -p $out/bin
    ln -s ${bun}/bin/bun $out/bin/node
  '';

  # On Linux, bun installs the glibc builds of Biome and the TypeScript compilers. Their loader path
  # (/lib64/ld-linux-*.so.2) is missing from the build sandbox and is a stub on NixOS, the forge's runner host
  # (stub-ld, exit 127), so they cannot start. Point each such executable under `<root>/node_modules/.bun` at
  # Nix's loader: every ELF executable whose loader is not in the store. A copy is patched, never the file
  # itself, because in a checkout bun hardlinks node_modules to its cache. Nothing happens on other systems.
  # The dev shell runs the same lines on the checkout.
  patchLoader =
    root:
    lib.optionalString isLinux ''
      if [ -d "${root}/node_modules/.bun" ]; then
        loader=$(cat ${pkgs.stdenv.cc}/nix-support/dynamic-linker)
        while IFS= read -r -d "" file; do
          interpreter=$(${pkgs.patchelf}/bin/patchelf --print-interpreter "$file" 2>/dev/null) || continue
          # Only an existing loader in the store is Nix's. NixOS has /lib64/ld-linux-x86-64.so.2 too, as stub-ld,
          # which refuses to start anything, so an existing loader path elsewhere proves nothing.
          case "$interpreter" in /nix/store/*) [ -e "$interpreter" ] && continue ;; esac
          cp "$file" "$file.patching"
          ${pkgs.patchelf}/bin/patchelf --set-interpreter "$loader" \
            --set-rpath "${lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib ]}" "$file.patching"
          mv "$file.patching" "$file"
        done < <(find "${root}/node_modules/.bun" -path '*linux-*' -type f -perm -u+x -print0)
      fi
    '';

  # Shell lines that copy `src` and the dependencies to the new directory `dest`, writable.
  copy = src: dest: ''
    cp -R ${src} ${dest}
    chmod -R u+w ${dest}
    cp -R ${node-modules}/. ${dest}/
    chmod -R u+w ${dest}
  '';
in
{
  inherit node patchLoader;

  # The workspace's source for the checks and the web build: `infra/` (story 89, a Bun project of its own) is
  # neither built nor checked here. The folder may not exist yet.
  source =
    src:
    lib.fileset.toSource {
      root = src;
      fileset = lib.fileset.difference src (lib.fileset.maybeMissing (src + "/infra"));
    };

  # A derivation that runs `script` in a writable copy of `src` with its dependencies, and succeeds when the
  # script does. Its output is empty unless the script writes `$out`. The copy is an empty git repository:
  # scripts/check-imports.ts, check-agents-pure, `just test-bun` and two tests list files with
  # `git ls-files --others`, and Biome reads .gitignore through git.
  run =
    name:
    {
      src,
      nativeBuildInputs ? [ ],
      env ? { },
    }:
    script:
    pkgs.runCommand name
      {
        nativeBuildInputs = [
          bun
          node
          pkgs.git
          pkgs.just
        ]
        ++ nativeBuildInputs;
        inherit env;
      }
      ''
        export HOME=$TMPDIR/home
        # A login shell's names, which a build lacks: libraries default to them (pg's user is $USER).
        USER=$(id -un 2>/dev/null || echo nixbld)
        export USER LOGNAME=$USER
        mkdir -p "$HOME"
        export BUN_INSTALL_CACHE_DIR=$TMPDIR/bun-cache
        git config --global user.name check
        git config --global user.email check@example.invalid
        git config --global init.defaultBranch main
        ${copy src "$TMPDIR/work"}
        ${patchLoader "$TMPDIR/work"}
        # The scripts that `.bin` links to: their `#!/usr/bin/env node` becomes this build's node, which is bun.
        find "$TMPDIR/work" -path '*/node_modules/.bin/*' -print0 | xargs -0 -r readlink -f | sort -u \
          | while IFS= read -r file; do if [ -f "$file" ]; then echo "$file"; fi; done >bin-targets
        mapfile -t targets <bin-targets
        if [ "''${#targets[@]}" -gt 0 ]; then patchShebangs --build "''${targets[@]}" >/dev/null; fi
        cd "$TMPDIR/work"
        git init --quiet
        ${script}
        [ -e "$out" ] || touch "$out"
      '';

  # The tree the packages ship: `src` with its dependencies, read-only in the store. Nothing patches it: the
  # apps run on bun from the store and start no executable from node_modules.
  tree =
    name: src:
    pkgs.runCommand name { } ''
      ${copy src "$out"}
    '';
}
