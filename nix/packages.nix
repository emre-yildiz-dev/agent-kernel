# The flake's packages, per system (AD-25 rule 2, REQ-408): the pinned bun, the workspace's installed
# dependencies, and the four applications built on them with no network.
#
# - `server`, `worker`, `cli`: `bin/agent-kernel-<name>` (`meta.mainProgram`) runs the app's TypeScript entry
#   with bun from the store: `apps/server/src/main.ts`, `apps/worker/src/main.ts`, `apps/cli/src/bin.ts`. Nothing
#   is bundled: the command line app imports `commands/<name>.ts` at run time. The tree they share holds every
#   workspace package and `packages/db/drizzle`, the migrations. The wrappers set no port and no other setting.
# - `web`: a directory with `index.html`, the vite build of `apps/web`, served as static files.
{ nixpkgs, src }:
nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ] (
  system:
  let
    pkgs = nixpkgs.legacyPackages.${system};
    inherit (pkgs) lib;
    fs = lib.fileset;
    bun = import ./bun.nix { inherit pkgs; };
    node-modules = import ./deps.nix { inherit pkgs bun src; };
    workspace = import ./workspace.nix { inherit pkgs bun node-modules; };

    # What the apps read at run time: the root manifests and settings, the workspace packages and the apps,
    # tests and vendored sources left out.
    appSrc = fs.toSource {
      root = src;
      fileset = fs.difference (fs.unions [
        (src + "/package.json")
        (src + "/bunfig.toml")
        (src + "/tsconfig.base.json")
        (src + "/packages")
        (src + "/apps")
      ]) (fs.fileFilter (file: lib.hasSuffix ".test.ts" file.name) src);
    };
    tree = workspace.tree "agent-kernel-tree" appSrc;

    app =
      name: entry:
      pkgs.writeShellApplication {
        name = "agent-kernel-${name}";
        text = ''
          # The tree is read-only: bun keeps no transpiler cache.
          export BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
          exec ${bun}/bin/bun ${tree}/apps/${name}/src/${entry} "$@"
        '';
        derivationArgs.passthru = { inherit tree; };
      };
  in
  {
    inherit bun node-modules;
    server = app "server" "main.ts";
    worker = app "worker" "main.ts";
    cli = app "cli" "bin.ts";
    web = workspace.run "agent-kernel-web" { src = workspace.source src; } ''
      cd apps/web
      bunx --bun vite build --outDir "$TMPDIR/web-dist" --emptyOutDir
      cp -R "$TMPDIR/web-dist" $out
      chmod -R u+w $out
      test -f $out/index.html
    '';
  }
)
