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
  # Computed by `nix run .#refresh-hashes` on aarch64-darwin, with `target` set.
  aarch64-darwin = "sha256-akNG2mZUTHCMXpBoIlAsUoWT/7OaThBIYYfQr63WIH4=";
  # Computed by `nix run .#refresh-hashes` on aarch64-darwin, with `target` set.
  aarch64-linux = "sha256-fAiky6e1B3K/IfDM64yQHPLoULNBzfo3EQfK66UeAvY=";
  # Computed by `nix run .#refresh-hashes` on aarch64-darwin, with `target` set.
  x86_64-linux = "sha256-Sz9gW7gMpIDq+/fRLH5idvX1rQzosrRB3r4s8iSBGpQ=";
}
