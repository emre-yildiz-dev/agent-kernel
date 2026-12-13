# Bun pinned to 1.4.5, the version of the architecture's Stack table and of package.json's packageManager
# (AD-25). The version and the release archives are pinned here, so a `nix flake update` that moves nixpkgs'
# bun to another version does not move this one: the lockfile format and the dependency hashes in ./deps.nix
# follow it. The rest of the build (patching, signing) is still nixpkgs' recipe, which takes `src` from
# `passthru.sources`; `nix develop -c bun --version` on each system checks the binary itself.
{ pkgs }:
let
  version = "1.4.5";
  release = "https://github.com/oven-sh/bun/releases/download/bun-v${version}";
in
pkgs.bun.overrideAttrs (old: {
  inherit version;
  __intentionallyOverridingVersion = true;
  passthru = old.passthru // {
    sources = {
      aarch64-darwin = pkgs.fetchurl {
        url = "${release}/bun-darwin-aarch64.zip";
        hash = "sha256-tda8LhPK8U5XyJZh6J79Bz/xYWW0G/5DiCYWQQYJzRA=";
      };
      aarch64-linux = pkgs.fetchurl {
        url = "${release}/bun-linux-aarch64.zip";
        hash = "sha256-GGVqO/DqVkH1eWrkITt1JVV5pwoP3tLzN5M3hVaM34Q=";
      };
      x86_64-linux = pkgs.fetchurl {
        url = "${release}/bun-linux-x64-baseline.zip";
        hash = "sha256-3LI6GKHC//EtV7zvaW27tC62f94p9DgW7LWVRZokxGM=";
      };
    };
  };
})
