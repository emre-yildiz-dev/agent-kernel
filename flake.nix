{
  description = "agent-kernel dev shell: bun, just, docker-compose, git, PostgreSQL 19";
  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixpkgs-unstable";
  };
  outputs =
    { self, nixpkgs, ... }:
    let
      forAllSystems =
        function:
        nixpkgs.lib.genAttrs nixpkgs.lib.systems.flakeExposed (
          system: function nixpkgs.legacyPackages.${system}
        );
      # The systems bun and this nixpkgs support: the forge's runners (x86_64-linux) and the developers' machines.
      forBunSystems =
        function:
        nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ] (
          system: function nixpkgs.legacyPackages.${system}
        );
    in
    {
      formatter = forAllSystems (pkgs: pkgs.alejandra);
      packages = import ./nix/packages.nix { inherit nixpkgs; src = ./.; };
      nixosModules.default = import ./nix/module.nix { inherit self; };
      # `nix run .#refresh-hashes`: rewrites nix/deps-hashes.nix after a change to bun.lock or a manifest.
      apps = forBunSystems (pkgs: {
        refresh-hashes = {
          type = "app";
          program = "${import ./nix/refresh-hashes.nix { inherit pkgs; }}/bin/refresh-hashes";
          meta.description = "Rewrite nix/deps-hashes.nix for every system after a lockfile or manifest change";
        };
      });
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            (self.packages.${pkgs.stdenv.hostPlatform.system}.bun or bun)
            just
            docker-compose
            # `just setup` and `just test-bun` call git; macOS's /usr/bin/git is a stub without the Xcode tools.
            git
            # `just test-integration-nix` starts its own server where Docker is absent (the forge's `nix` runner).
            postgresql_19
          ];
          # On Linux, Biome's and the TypeScript compilers' glibc builds are patched to Nix's loader (nix/workspace.nix).
          shellHook = ''
            root=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
            ${(import ./nix/workspace.nix {
              inherit pkgs;
              bun = self.packages.${pkgs.stdenv.hostPlatform.system}.bun or pkgs.bun;
              node-modules = null;
            }).patchLoader "$root"}
          '';
        };
      });
      # Every gate is a pure derivation (AD-25 rule 2): the checks of `just ci` in nix/checks.nix, the
      # packages, and the workflow, justfile and dev shell below. `nix flake check` is CI.
      checks = forBunSystems (
        pkgs:
        let
          inherit (pkgs.stdenv.hostPlatform) system;
          # The forge's host runner label; actionlint knows only GitHub's hosted labels.
          actionlintConfig = pkgs.writeText "actionlint.yaml" ''
            self-hosted-runner:
              labels: [nix]
          '';
        in
        import ./nix/checks.nix {
          inherit pkgs;
          src = ./.;
          inherit (self.packages.${system}) bun node-modules;
          packages = self.packages.${system};
        }
        // {
          # The dev shell, and so every tool `just ci` uses, builds for this system.
          devShell = self.devShells.${system}.default;
          # The workflow is valid, and the shell of each `run:` step passes shellcheck.
          workflow = pkgs.runCommand "check-workflow" { nativeBuildInputs = [ pkgs.actionlint pkgs.shellcheck ]; } ''
            actionlint -config-file ${actionlintConfig} ${./.forgejo/workflows/check.yml}
            touch $out
          '';
          # The justfile parses, and the database recipe the workflow calls passes shellcheck.
          justfile = pkgs.runCommand "check-justfile" { nativeBuildInputs = [ pkgs.just pkgs.shellcheck ]; } ''
            just --justfile ${./justfile} --working-directory . --list >/dev/null
            just --justfile ${./justfile} --working-directory . --show test-integration-nix | sed -n '/^    #!/,$p' | sed 's/^    //' >recipe.sh
            shellcheck --shell=bash recipe.sh
            touch $out
          '';
          # Two instances of nixosModules.default evaluate together (REQ-422), and the matrix of nix/module-eval.nix.
          module-eval = import ./nix/module-eval.nix { inherit pkgs self nixpkgs; };
        }
      );
    };
}
