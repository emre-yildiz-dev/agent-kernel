# The pure checks of the workspace (AD-25 rule 2, REQ-409, REQ-455): every recipe of `just ci`, one check per
# repository check script and the statistics test, each a derivation that runs without network on a writable
# copy of the source with the pinned dependencies (./workspace.nix).
#
# The recipes run through `just` where they are one line, so a check runs what the pre-commit hook runs. A
# recipe with a shebang cannot (the sandbox has no /usr/bin/env), so its body is taken from the justfile and
# run with bash.
{
  pkgs,
  src,
  bun,
  node-modules,
  packages,
}:
let
  inherit (pkgs) lib;
  workspace = import ./workspace.nix { inherit pkgs bun node-modules; };
  run = name: script: workspace.run "check-${name}" { src = workspace.source src; } script;

  # The body of a shebang recipe of the justfile, as a bash script.
  recipeBody = recipe: ''
    just --show ${recipe} | sed -n '/^    #!/,$p' | sed 's/^    //' >"$TMPDIR/${recipe}.sh"
    bash "$TMPDIR/${recipe}.sh"
  '';

  # One check per `scripts/check-<name>.ts`: a new script is a new check without an edit here. The vendored
  # tree is checked in its tree form: the source has no git history (the pre-commit hook keeps the git form).
  scriptChecks = lib.mapAttrs' (
    file: _:
    let
      name = lib.removeSuffix ".ts" file;
    in
    lib.nameValuePair name (run name ''
      CHECK_VENDOR_FORM=tree bun scripts/${file}
    '')
  ) (lib.filterAttrs (file: type: type == "regular" && builtins.match "check-[a-z0-9-]+\\.ts" file != null) (builtins.readDir (src + "/scripts")));

  # The recipes of `just ci` and the checks that run them (REQ-455). `ci-recipes` fails when `ci` runs a recipe
  # that is not a key here, or when a check named here is not an attribute of the checks below.
  ciRecipes = {
    checks = lib.attrNames scriptChecks;
    lint = [ "lint" ];
    check = [ "typecheck" ];
    test = [ "unit" ];
    test-web = [ "web" ];
    test-bun = [ "bun-tests" ];
  };

  checks = scriptChecks // {
    # The pinned dependencies themselves: a stale hash in nix/deps-hashes.nix turns this check red by name.
    node-modules = node-modules;

    lint = run "lint" "just lint";
    typecheck = run "typecheck" "just check";
    unit = run "unit" "just test";
    # The statistics module's test (AD-24) on its own, so that a red statistics test shows by name.
    statistics = run "statistics" "bunx --bun vitest run --project=unit packages/kernel/test/rules/stats.test.ts";
    web = run "web" "just test-web";
    bun-tests = run "bun-tests" (recipeBody "test-bun");

    # The four packages build, and the command line app runs from its package.
    packages = pkgs.runCommand "check-packages" { } ''
      echo ${packages.server} ${packages.worker} ${packages.web}/index.html
      HOME=$TMPDIR ${lib.getExe packages.cli} help | tee help.txt
      grep -q '^Usage: ' help.txt
      touch $out
    '';
  };

  missingChecks = lib.filter (name: !(checks ? ${name})) (lib.concatLists (lib.attrValues ciRecipes));
in
checks
// {
  ci-recipes = pkgs.runCommand "check-ci-recipes" { nativeBuildInputs = [ pkgs.just ]; } ''
    for check in ${lib.escapeShellArgs missingChecks}; do
      echo "nix/checks.nix maps a recipe of just ci to the check '$check', which does not exist"; exit 1
    done
    deps=$(just --justfile ${src + "/justfile"} --working-directory . --show ci | sed -n 's/^ci:\(.*\)$/\1/p')
    for recipe in $deps; do
      case " ${lib.concatStringsSep " " (lib.attrNames ciRecipes)} " in
        *" $recipe "*) ;;
        *) echo "just ci runs the recipe '$recipe', which no flake check covers (nix/checks.nix)"; exit 1 ;;
      esac
    done
    touch $out
  '';
}
