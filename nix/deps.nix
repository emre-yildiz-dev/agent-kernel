# The Bun workspace's installed dependencies as a fixed-output derivation (AD-25, rule 3).
#
# `bun install --frozen-lockfile` runs with network, which only a fixed-output derivation is given, and its
# result is pinned by the hash of ./deps-hashes.nix for its target system. Bun installs only the optional
# dependencies that match an operating system, a CPU and, on Linux, a libc, so each system has its own hash.
# The install names all three for the target instead of letting bun detect them. The same install then runs
# on any machine, so one system can compute another's hash: build this file with `target` set to it.
#
# The output holds every `node_modules` folder of the workspace at its path from the repository root:
# `node_modules/` and `packages/<name>/node_modules/`, `apps/<name>/node_modules/` where bun made one.
#
# The derivation's name carries a digest of the lockfile, the manifests, this file and the target. A
# fixed-output path depends only on the name and the hash, so without it a changed lockfile or install recipe
# would reuse the old output already in the store; with it, the install runs again and fails on a stale hash.
{
  pkgs,
  bun,
  src,
  hashes ? import ./deps-hashes.nix,
  # The system bun installs for. It defaults to the system the derivation builds on.
  target ? pkgs.stdenv.hostPlatform.system,
}:
let
  inherit (pkgs) lib;
  fs = lib.fileset;
  # The lockfile, bun's settings and every workspace manifest: all that `bun install` reads.
  manifests = fs.unions [
    (src + "/bun.lock")
    (src + "/bunfig.toml")
    (fs.fileFilter (file: file.name == "package.json") (src + "/packages"))
    (fs.fileFilter (file: file.name == "package.json") (src + "/apps"))
    (src + "/package.json")
  ];
  installSrc = fs.toSource {
    root = src;
    fileset = manifests;
  };
  digest = builtins.substring 0 12 (
    builtins.hashString "sha256" (
      lib.concatMapStrings (file: builtins.hashFile "sha256" file) (fs.toList manifests)
      + builtins.hashFile "sha256" ./deps.nix
      + target
    )
  );
  # Linux builds use glibc: bun itself is linked against it, and the dev shell patches glibc builds to Nix's loader.
  platformFlags =
    {
      x86_64-linux = [ "--os=linux" "--cpu=x64" "--libc=glibc" ];
      aarch64-linux = [ "--os=linux" "--cpu=arm64" "--libc=glibc" ];
      aarch64-darwin = [ "--os=darwin" "--cpu=arm64" ];
    }
    .${target} or (throw "agent-kernel: no dependency platform for ${target}");
in
pkgs.stdenvNoCC.mkDerivation {
  pname = "agent-kernel-node-modules-${digest}";
  version = bun.version;
  src = installSrc;

  nativeBuildInputs = [ bun ];

  dontConfigure = true;
  dontFixup = true;

  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    export BUN_INSTALL_CACHE_DIR=$TMPDIR/bun-cache
    export SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
    # No lifecycle script runs. This differs from the dev shell's install, where bun runs the scripts of its
    # default trusted packages. A compiled addon would tie the output to store paths; the platform builds bun
    # picks by --os, --cpu and --libc are prebuilt and need no script.
    bun install --frozen-lockfile --ignore-scripts --no-progress --no-summary --backend=copyfile \
      ${lib.escapeShellArgs platformFlags}
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    while IFS= read -r -d "" dir; do
      mkdir -p "$out/$(dirname "$dir")"
      cp -a "$dir" "$out/$dir"
    done < <(find . -type d -name node_modules -prune -print0)
    # Bun 1.4.5 links the `.bin` folder inside a package's own folder under node_modules/.bun racily: on a slow
    # machine (x86_64 under emulation) the one of @vitest/coverage-v8 was missing, so the output, and its hash,
    # depended on timing. Nothing runs from those folders (`bunx` and the recipes use node_modules/.bin and the
    # workspaces' own), so they are dropped, and the output is the same on every machine.
    rm -rf "$out"/node_modules/.bun/*/node_modules/.bin
    runHook postInstall
  '';

  outputHashMode = "recursive";
  outputHashAlgo = "sha256";
  outputHash = hashes.${target} or lib.fakeHash;

  passthru = { inherit digest target; };
}
