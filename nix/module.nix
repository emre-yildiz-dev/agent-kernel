# `nixosModules.default`: named agent-kernel instances on one NixOS host (AD-25, REQ-412..REQ-488; the forge
# session's host contract, kernel-host-contract.md section 2 and its revisions in section 4).
#
# Ported from the host's stub (`modules/agent-kernel-stub.nix` on `kernel-prep` of the host configuration repository), whose eval tests
# pin the contract: option interface, unit names, User=, LoadCredential / EnvironmentFile wiring, ordering, users,
# databases, vhosts, ports. Only the stub's placeholders are replaced, by this flake's own packages. Keep the rest as
# it is: the host's tests count the `agent-kernel-*` services, the occurrences of the body limit in the vhost text,
# the models file's store path and the priority of `authentication`.
#
# Per instance <n>: four units `agent-kernel-<n>-{migrate,bootstrap,server,worker}`, users `<db>` and `<db>_worker`
# (one PostgreSQL role `<db>`, peer auth through the ident map `agent-kernel-<db>`), and a Caddy vhost per domain.
# Secret options are strings, never paths: a path literal would be copied into the store (REQ-417).
{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.agent-kernel;
  flakePackages = self.packages.${pkgs.stdenv.hostPlatform.system};
  inherit (lib)
    mkOption
    mkEnableOption
    mkIf
    types
    ;

  # The command line app runs `apps/cli/src/commands/<name>.ts`: `migrate` and `bootstrap`.
  cliCommand = name: "${lib.getExe cfg.package.cli} ${name}";

  instanceModule =
    { name, ... }:
    {
      options = {
        mode = mkOption {
          type = types.enum [
            "sim"
            "live"
          ];
          description = "Which mode the instance runs in.";
        };
        domain = mkOption {
          type = types.str;
          description = "Public domain; the Caddy vhost and PUBLIC_ORIGIN=https://<domain>.";
        };
        port = mkOption {
          type = types.port;
          description = "The server binds 127.0.0.1:<port>.";
        };
        database = mkOption {
          # db name = db role = unix user/group the units run as (peer auth, ensureDBOwnership).
          type = types.strMatching "[a-z_][a-z0-9_]*";
          description = "Database name, also the role and the system user the instance's units run as.";
        };
        # Required, no defaults: one per role. Rendered to JSON; the bootstrap unit gets MODELS_FILE=<path>.
        models = lib.genAttrs [ "student" "teacher" "scoring" ] (role: {
          reference = mkOption {
            type = types.strMatching "[^:[:space:]]+:[^[:space:]]+";
            description = "The ${role} model, `<provider>:<model-id>`.";
          };
          inputPrice = mkOption {
            type = types.strMatching "[0-9]+(\\.[0-9]+)?";
            description = "The ${role} model's input price, decimal USD per 1M tokens.";
          };
          outputPrice = mkOption {
            type = types.strMatching "[0-9]+(\\.[0-9]+)?";
            description = "The ${role} model's output price, decimal USD per 1M tokens.";
          };
          maxOutputTokens = mkOption {
            type = types.ints.positive;
            description = "The ${role} model's output token cap per call (architecture 1.6.10); a JSON number in MODELS_FILE.";
          };
        });
        # Optional: the date of working day 1 (YYYY-MM-DD). Sets ANCHOR_DATE on the bootstrap unit only; seeds the
        # FIRST bootstrap only (a later change does nothing to an existing database). null = the bootstrap's own date.
        anchorDate = mkOption {
          type = types.nullOr (types.strMatching "[0-9]{4}-[0-9]{2}-[0-9]{2}");
          default = null;
          description = "Working day 1 for this instance (ANCHOR_DATE, bootstrap only); null = bootstrap's own working date.";
        };
        # Non-secret provider settings, as worker environment only (the keys stay in providerEnvFile: AWS_ACCESS_KEY_ID,
        # AWS_SECRET_ACCESS_KEY, [AWS_SESSION_TOKEN] in explicit mode, or AWS_BEARER_TOKEN_BEDROCK alone in api-key mode;
        # TYPESAFE_API_KEY, [OPENCODE_GO_API_KEY]). The forge's contract.
        providers = {
          bedrock.credentialsMode = mkOption {
            type = types.enum [
              "explicit"
              "iam-role"
              "api-key"
            ];
            description = "BEDROCK_CREDENTIALS_MODE on the worker. A Hetzner box has no IAM role: hosts set \"explicit\" (a key pair) or \"api-key\" (a Bedrock API key, AWS_BEARER_TOKEN_BEDROCK).";
          };
          bedrock.region = mkOption {
            type = types.strMatching "[a-z]{2}(-[a-z]+)+-[0-9]+";
            description = "AWS_REGION on the worker.";
          };
          typesafe.baseUrl = mkOption {
            type = types.nullOr types.str;
            default = null;
            description = "TYPESAFE_BASE_URL on the worker; null = the client's default (the variable is left out).";
          };
        };
        telemetry.enable = mkOption {
          type = types.bool;
          default = false;
          description = "Export telemetry (OTLP). Off by default.";
        };
        # Invite links (story 105, AD-25 rule 6): on the server unit only.
        invites.enable = mkOption {
          type = types.bool;
          default = false;
          description = "Take invite links (INVITES_ENABLED=true on the server). Off by default: nothing is rendered.";
        };
        invites.notBefore = mkOption {
          type = types.nullOr types.str;
          default = null;
          description = "INVITES_NOT_BEFORE on the server: an ISO 8601 time with a zone; links issued before it are refused. null = left out.";
        };
        secrets = {
          sessionSecretFile = mkOption {
            type = types.str;
            description = "Session secret; server only, via LoadCredential=session-secret:<path>.";
          };
          providerEnvFile = mkOption {
            type = types.str;
            description = "Provider credentials (dotenv KEY=value); worker only, via EnvironmentFile=<path>.";
          };
          seedPasswordsFile = mkOption {
            type = types.str;
            description = "Seed passwords; bootstrap only, via LoadCredential=seed-passwords:<path>.";
          };
        };
      };
    };

  unitName = n: part: "agent-kernel-${n}-${part}";

  # Non-secret environment, the same on every unit of an instance.
  envFor = i: {
    MODE = i.mode;
    PORT = toString i.port;
    # The role is explicit (= db name): the worker's OS user <db>_worker maps to role <db> via the peer map.
    DATABASE_URL = "postgresql:///${i.database}?host=/run/postgresql&user=${i.database}";
    PUBLIC_ORIGIN = "https://${i.domain}";
    TELEMETRY_EXPORT = if i.telemetry.enable then "true" else "false";
    # bun needs a writable HOME; /tmp is the unit's own (PrivateTmp) under ProtectSystem=strict.
    HOME = "/tmp";
    # Never ALLOW_DEFAULT_SEED_PASSWORD: a deployed instance must refuse the .env.example seed default.
  };

  # The instance's models as JSON in the store (not secret): { student|teacher|scoring: { reference, inputPrice, outputPrice } }.
  modelsFile =
    n: i:
    pkgs.writeText "agent-kernel-${n}-models.json" (
      builtins.toJSON (lib.mapAttrs (_: m: { inherit (m) reference inputPrice outputPrice maxOutputTokens; }) i.models)
    );

  # The worker runs as its own unix user `<db>_worker` (group `<db>`), so it cannot read the server's
  # credentials or /proc of the server; the other three run as `<db>`. Both map to the one role `<db>`.
  workerUser = i: "${i.database}_worker";

  hardening = n: i: {
    User = i.database;
    Group = i.database;
    ProtectSystem = "strict";
    StateDirectory = "agent-kernel/${n}";
    NoNewPrivileges = true;
    PrivateTmp = true;
    ProtectProc = "invisible";
    ProcSubset = "pid";
  };

  unitsFor =
    n: i:
    let
      migrate = "${unitName n "migrate"}.service";
      bootstrap = "${unitName n "bootstrap"}.service";
    in
    {
      ${unitName n "migrate"} = {
        description = "agent-kernel ${n}: database migrations";
        wantedBy = [ "multi-user.target" ];
        # postgresql.target = postgresql.service + postgresql-setup.service (where ensureDatabases/ensureUsers run).
        after = [ "postgresql.target" ];
        requires = [ "postgresql.target" ];
        before = [
          bootstrap
          "${unitName n "server"}.service"
          "${unitName n "worker"}.service"
        ];
        environment = envFor i;
        serviceConfig = hardening n i // {
          Type = "oneshot";
          RemainAfterExit = true;
          ExecStart = cliCommand "migrate";
        };
      };

      ${unitName n "bootstrap"} = {
        description = "agent-kernel ${n}: seed accounts";
        wantedBy = [ "multi-user.target" ];
        after = [ migrate ];
        requires = [ migrate ];
        environment = envFor i // {
          MODELS_FILE = "${modelsFile n i}";
        } // lib.optionalAttrs (i.anchorDate != null) { ANCHOR_DATE = i.anchorDate; };
        serviceConfig = hardening n i // {
          Type = "oneshot";
          RemainAfterExit = true;
          # The app reads $CREDENTIALS_DIRECTORY/seed-passwords.
          LoadCredential = [ "seed-passwords:${i.secrets.seedPasswordsFile}" ];
          ExecStart = cliCommand "bootstrap";
        };
      };

      ${unitName n "server"} = {
        description = "agent-kernel ${n}: HTTP server";
        wantedBy = [ "multi-user.target" ];
        after = [
          migrate
          bootstrap
        ];
        requires = [
          migrate
          bootstrap
        ];
        # Invite settings on the server only, and only when set (story 105).
        environment =
          envFor i
          // lib.optionalAttrs i.invites.enable { INVITES_ENABLED = "true"; }
          // lib.optionalAttrs (i.invites.notBefore != null) { INVITES_NOT_BEFORE = i.invites.notBefore; };
        serviceConfig = hardening n i // {
          Type = "simple";
          # The app reads $CREDENTIALS_DIRECTORY/session-secret.
          LoadCredential = [ "session-secret:${i.secrets.sessionSecretFile}" ];
          ExecStart = lib.getExe cfg.package.server;
          Restart = "on-failure";
        };
      };

      ${unitName n "worker"} = {
        description = "agent-kernel ${n}: background worker";
        wantedBy = [ "multi-user.target" ];
        # After the bootstrap too: the worker takes its mode from the database and refuses one not yet bootstrapped.
        after = [
          migrate
          bootstrap
        ];
        requires = [
          migrate
          bootstrap
        ];
        # The provider settings on the worker only; never on migrate, bootstrap or server.
        environment =
          envFor i
          // {
            BEDROCK_CREDENTIALS_MODE = i.providers.bedrock.credentialsMode;
            AWS_REGION = i.providers.bedrock.region;
          }
          // lib.optionalAttrs (i.providers.typesafe.baseUrl != null) {
            TYPESAFE_BASE_URL = i.providers.typesafe.baseUrl;
          };
        # No StateDirectory: it is chowned to the unit's User, and agent-kernel/<n> belongs to <db>.
        serviceConfig = removeAttrs (hardening n i) [ "StateDirectory" ] // {
          User = workerUser i;
          Type = "simple";
          EnvironmentFile = i.secrets.providerEnvFile;
          ExecStart = lib.getExe cfg.package.worker;
          Restart = "on-failure";
          # An interrupted cron tick takes about 16 s to end (the engine's 15 s entity termination timeout).
          TimeoutStopSec = 60;
        };
      };
    };

  instances = lib.attrValues cfg.instances;
  allUnique = xs: lib.length (lib.unique xs) == lib.length xs;
in
{
  options.services.agent-kernel = {
    enable = mkEnableOption "agent-kernel";
    # The flake's own builds (nix/packages.nix): bin/agent-kernel-{server,worker,cli} and the web folder.
    package = lib.genAttrs [ "server" "worker" "cli" "web" ] (
      name:
      mkOption {
        type = types.package;
        default = flakePackages.${name};
        defaultText = lib.literalExpression "self.packages.\${pkgs.stdenv.hostPlatform.system}.${name}";
        description = "The agent-kernel ${name} package.";
      }
    );
    instances = mkOption {
      type = types.attrsOf (types.submodule instanceModule);
      default = { };
      description = "agent-kernel instances, keyed by instance name <n> (units agent-kernel-<n>-*).";
    };
  };

  config = mkIf cfg.enable {
    assertions = [
      {
        assertion = allUnique (map (i: i.port) instances);
        message = "services.agent-kernel: two instances share a port.";
      }
      {
        assertion = allUnique (map (i: i.database) instances);
        message = "services.agent-kernel: two instances share a database (and so a user).";
      }
      {
        assertion = allUnique (lib.concatMap (i: [ i.database (workerUser i) ]) instances);
        message = "services.agent-kernel: an instance's worker user collides with another user.";
      }
      {
        assertion = allUnique (map (i: i.domain) instances);
        message = "services.agent-kernel: two instances share a domain.";
      }
      {
        # A secret path in the store is world-readable (REQ-417): it must be a runtime path such as sops-nix's.
        assertion = builtins.all (
          i:
          builtins.all (p: lib.hasPrefix "/" p && !(lib.hasPrefix builtins.storeDir p)) (
            lib.attrValues i.secrets
          )
        ) instances;
        message = "services.agent-kernel: every secret path must be absolute and outside ${builtins.storeDir}.";
      }
      {
        # The name is part of unit names and of StateDirectory.
        assertion = builtins.all (n: builtins.match "[a-z][a-z0-9-]*" n != null) (lib.attrNames cfg.instances);
        message = "services.agent-kernel: an instance name must match [a-z][a-z0-9-]*.";
      }
    ];

    users.users = lib.listToAttrs (
      lib.concatMap (i: [
        (lib.nameValuePair i.database {
          isSystemUser = true;
          group = i.database;
        })
        (lib.nameValuePair (workerUser i) {
          isSystemUser = true;
          group = i.database;
        })
      ]) instances
    );
    users.groups = lib.listToAttrs (map (i: lib.nameValuePair i.database { }) instances);

    services.postgresql = {
      enable = true;
      ensureDatabases = map (i: i.database) instances;
      ensureUsers = map (i: {
        name = i.database;
        ensureDBOwnership = true;
      }) instances;
      # One role per instance, two unix users: peer auth through a map. pg_ident.conf: MAP SYSTEM-USER PG-USER.
      identMap = lib.concatMapStrings (i: ''
        agent-kernel-${i.database} ${i.database} ${i.database}
        agent-kernel-${i.database} ${workerUser i} ${i.database}
      '') instances;
      # Default priority (1000): after NixOS's mkBefore header, BEFORE its mkAfter defaults
      # (`local all postgres peer map=postgres`, `local all all peer`); pg_hba.conf is first-match.
      authentication = lib.concatMapStrings (i: ''
        local ${i.database} ${i.database} peer map=agent-kernel-${i.database}
      '') instances;
    };

    systemd.services = lib.mkMerge (lib.mapAttrsToList unitsFor cfg.instances);

    services.caddy.virtualHosts = lib.listToAttrs (
      map (
        i:
        lib.nameValuePair i.domain {
          # The app's API is entirely under /api. The SSE stream is handled first, unbuffered
          # (flush_interval -1); reverse_proxy has no read/response timeout by default, so it may stay open.
          extraConfig = ''
            # 4,000,000 bytes, decimal by decision (arch 1.5.2); uploads capped at 3,000,000 by the app
            request_body {
              max_size 4MB
            }
            handle /api/exports/updates {
              reverse_proxy 127.0.0.1:${toString i.port} {
                flush_interval -1
              }
            }
            handle /api/* {
              reverse_proxy 127.0.0.1:${toString i.port}
            }
            handle {
              root * ${cfg.package.web}
              try_files {path} /index.html
              file_server
            }
          '';
        }
      ) instances
    );
  };
}
