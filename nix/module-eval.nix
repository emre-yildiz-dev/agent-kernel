# The flake check `module-eval` (REQ-422 and the module's matrix): evaluates `nixosModules.default` on an
# x86_64-linux container system with the instances `sim` and `live`, as the host contract sets them, and reduces
# what the units, users, PostgreSQL and Caddy hold to names -> booleans. The check fails listing every false name.
#
# Evaluation only: no VM (the forge has no KVM). The JSON holds booleans and no string context, so the check builds
# on any bun system; the system's `toplevel.drvPath` is forced, so the whole x86_64-linux system instantiates.
#
# The negative cases are `extendModules` of the base: a shared port (the module's own assertion), a missing model
# reference (an evaluation error, with the complete pair as its control), a secret path in the store, a bad instance
# name, and `sim` alone. What only a running box shows (peer auth, unit order at boot, TLS) is story 86's.
{
  pkgs,
  self,
  nixpkgs,
}:
let
  inherit (nixpkgs) lib;

  models = {
    student = { reference = "test:student"; inputPrice = "1"; outputPrice = "2"; maxOutputTokens = 4096; };
    teacher = { reference = "test:teacher"; inputPrice = "3.5"; outputPrice = "4"; maxOutputTokens = 8192; };
    scoring = { reference = "test:scoring"; inputPrice = "0.25"; outputPrice = "0.5"; maxOutputTokens = 1024; };
  };
  providers = {
    bedrock.credentialsMode = "explicit";
    bedrock.region = "eu-central-1";
    typesafe.baseUrl = null;
  };
  secretsOf = n: {
    sessionSecretFile = "/run/secrets/kernel/${n}/session_secret";
    providerEnvFile = "/run/secrets/kernel/${n}/provider_env";
    seedPasswordsFile = "/run/secrets/kernel/${n}/seed_passwords";
  };

  expected = {
    sim = { mode = "sim"; domain = "kernel.techmr.org"; port = 3000; database = "kernel_sim"; };
    live = { mode = "live"; domain = "live.kernel.techmr.org"; port = 3001; database = "kernel_live"; };
  };

  base = {
    boot.isContainer = true;
    system.stateVersion = "26.11";
    services.postgresql.enable = true;
    services.caddy.enable = true;
    services.agent-kernel = {
      enable = true;
      instances.sim = expected.sim // {
        anchorDate = "2026-11-26";
        inherit models providers;
        secrets = secretsOf "sim";
      };
    };
  };

  liveInstance = {
    services.agent-kernel.instances.live = expected.live // {
      inherit models providers;
      secrets = secretsOf "live";
    };
  };

  simOnly = nixpkgs.lib.nixosSystem {
    system = "x86_64-linux";
    modules = [
      self.nixosModules.default
      base
    ];
  };
  extend = system: module: system.extendModules { modules = [ module ]; };

  pair = extend simOnly liveInstance;
  sharedPort = extend pair { services.agent-kernel.instances.live.port = lib.mkForce 3000; };
  # `live` without its scoring model's reference: the option has no default.
  missingModel = extend simOnly {
    services.agent-kernel.instances.live = expected.live // {
      models = {
        inherit (models) student teacher;
        scoring = { inherit (models.scoring) inputPrice outputPrice maxOutputTokens; };
      };
      inherit providers;
      secrets = secretsOf "live";
    };
  };
  secretInStore = extend pair {
    services.agent-kernel.instances.live.secrets.sessionSecretFile = lib.mkForce "${builtins.storeDir}/abc-session_secret";
  };
  secretRelative = extend pair {
    services.agent-kernel.instances.live.secrets.providerEnvFile = lib.mkForce "secrets/provider_env";
  };
  # live without its scoring model's maxOutputTokens (required), and with zero (not positive).
  missingMaxTokens = extend simOnly {
    services.agent-kernel.instances.live = expected.live // {
      models = {
        inherit (models) student teacher;
        scoring = { inherit (models.scoring) reference inputPrice outputPrice; };
      };
      inherit providers;
      secrets = secretsOf "live";
    };
  };
  zeroMaxTokens = extend pair {
    services.agent-kernel.instances.live.models.scoring.maxOutputTokens = lib.mkForce 0;
  };
  # live with a TypeSafe base URL set; a region that is not one.
  typesafeSet = extend pair {
    services.agent-kernel.instances.live.providers.typesafe.baseUrl = lib.mkForce "https://typesafe.example.org/v1";
  };
  # live in api-key mode (a Bedrock API key); a mode that is not one.
  apiKeyMode = extend pair {
    services.agent-kernel.instances.live.providers.bedrock.credentialsMode = lib.mkForce "api-key";
  };
  badMode = extend pair {
    services.agent-kernel.instances.live.providers.bedrock.credentialsMode = lib.mkForce "bearer";
  };
  badRegion = extend pair {
    services.agent-kernel.instances.live.providers.bedrock.region = lib.mkForce "Frankfurt";
  };
  # Story 105: invites on for live, with a revocation time; sim keeps the default (off).
  invitesOn = extend pair {
    services.agent-kernel.instances.live.invites = {
      enable = true;
      notBefore = "2026-12-13T10:00:00Z";
    };
  };
  badName = extend pair {
    services.agent-kernel.instances.Bad_Name = {
      mode = "live";
      domain = "bad.example.org";
      port = 3002;
      database = "kernel_bad";
      inherit models providers;
      secrets = secretsOf "bad";
    };
  };

  # The failed assertions' messages of a system.
  failed = system: map (a: a.message) (lib.filter (a: !a.assertion) system.config.assertions);
  fails = system: words: lib.any (m: lib.hasInfix words m) (failed system);

  # Forces the bootstrap unit's environment, MODELS_FILE included (systemd.services values are lazy).
  bootstrapEnv = system: n: system.config.systemd.services."agent-kernel-${n}-bootstrap".environment;
  forcesModels = system: n: (builtins.tryEval (builtins.deepSeq (bootstrapEnv system n) true)).success;

  parts = [ "migrate" "bootstrap" "server" "worker" ];

  # REQ-561 (story 86): the server AND the worker are ordered after, and require, their instance's bootstrap unit (the
  # worker takes its mode from the database and refuses one not yet bootstrapped; on the box it crash-looped without it).
  afterBootstrap = config: n:
    let
      u = config.systemd.services;
      boot = "agent-kernel-${n}-bootstrap.service";
    in
    lib.all (p: lib.elem boot u."agent-kernel-${n}-${p}".after && lib.elem boot u."agent-kernel-${n}-${p}".requires)
      [ "server" "worker" ];
  toList = v: if v == null then [ ] else if builtins.isList v then v else [ v ];

  # One instance's checks in a system's config.
  instanceChecks =
    config: n: e:
    let
      u = config.systemd.services;
      unit = part: u."agent-kernel-${n}-${part}";
      sc = part: (unit part).serviceConfig;
      env = part: (unit part).environment;
      svc = part: "agent-kernel-${n}-${part}.service";
      creds = part: toList ((sc part).LoadCredential or null);
      envFiles = part: toList ((sc part).EnvironmentFile or null);
      s = secretsOf n;
      # Store paths compared as plain text: `builtins.match` refuses a string with context.
      plain = builtins.unsafeDiscardStringContext;
      vhost = plain config.services.caddy.virtualHosts.${e.domain}.extraConfig;
      cfgPkg = config.services.agent-kernel.package;
      exe = p: plain (lib.getExe p);
      exec = part: plain (toString (sc part).ExecStart);
    in
    lib.mapAttrs' (name: value: lib.nameValuePair "${n}_${name}" value) {
      units = lib.all (p: u ? "agent-kernel-${n}-${p}") parts;
      users = (sc "server").User == e.database
        && (sc "migrate").User == e.database
        && (sc "bootstrap").User == e.database
        && (sc "worker").User == "${e.database}_worker"
        && lib.all (p: (sc p).Group == e.database) parts
        && config.users.users.${e.database}.isSystemUser
        && config.users.users."${e.database}_worker".group == e.database;
      ident_map = lib.hasInfix "agent-kernel-${e.database} ${e.database} ${e.database}\n" config.services.postgresql.identMap
        && lib.hasInfix "agent-kernel-${e.database} ${e.database}_worker ${e.database}\n" config.services.postgresql.identMap
        && lib.hasInfix "local ${e.database} ${e.database} peer map=agent-kernel-${e.database}\n" config.services.postgresql.authentication;
      # REQ-414: migrate first; bootstrap after it; the server after both; the worker after migrate.
      order = lib.all (p: lib.elem (svc p) (unit "migrate").before) [ "bootstrap" "server" "worker" ]
        && lib.elem "postgresql.target" (unit "migrate").after
        && lib.elem "postgresql.target" (unit "migrate").requires
        && lib.elem (svc "migrate") (unit "bootstrap").requires
        && lib.elem (svc "migrate") (unit "bootstrap").after
        && lib.all (p: lib.elem (svc p) (unit "server").requires && lib.elem (svc p) (unit "server").after) [ "migrate" "bootstrap" ]
        && lib.elem (svc "migrate") (unit "worker").requires
        && lib.elem (svc "migrate") (unit "worker").after;
      # REQ-561, sim and live together.
      after_bootstrap = afterBootstrap config n;
      types = (sc "migrate").Type == "oneshot" && (sc "migrate").RemainAfterExit
        && (sc "bootstrap").Type == "oneshot" && (sc "bootstrap").RemainAfterExit
        && (sc "server").Type == "simple" && (sc "worker").Type == "simple"
        && (sc "server").Restart == "on-failure" && (sc "worker").Restart == "on-failure";
      # REQ-415: one secret per unit, by its contract mechanism; migrate none.
      secrets = creds "server" == [ "session-secret:${s.sessionSecretFile}" ] && envFiles "server" == [ ]
        && creds "bootstrap" == [ "seed-passwords:${s.seedPasswordsFile}" ] && envFiles "bootstrap" == [ ]
        && envFiles "worker" == [ s.providerEnvFile ] && creds "worker" == [ ]
        && creds "migrate" == [ ] && envFiles "migrate" == [ ];
      # REQ-457, REQ-418, REQ-419: the names the apps read, the socket URL with the role, telemetry off.
      env = lib.all (p:
        (env p).MODE == e.mode
        && (env p).PORT == toString e.port
        && (env p).PUBLIC_ORIGIN == "https://${e.domain}"
        && (env p).DATABASE_URL == "postgresql:///${e.database}?host=/run/postgresql&user=${e.database}"
        && (env p).TELEMETRY_EXPORT == "false"
        && (env p).HOME == "/tmp") parts;
      # REQ-440.
      no_default_seed_password = lib.all (p: !((env p) ? ALLOW_DEFAULT_SEED_PASSWORD)) parts;
      # REQ-439: the models as a JSON file in the store, on the bootstrap unit only.
      models_file = builtins.match "/nix/store/[^/]+-agent-kernel-${n}-models\\.json" (plain ((env "bootstrap").MODELS_FILE or "")) != null
        && lib.all (p: !((env p) ? MODELS_FILE)) [ "migrate" "server" "worker" ];
      # REQ-488: ANCHOR_DATE on the bootstrap unit only, and only when set.
      anchor_date = ((env "bootstrap").ANCHOR_DATE or null) == config.services.agent-kernel.instances.${n}.anchorDate
        && lib.all (p: !((env p) ? ANCHOR_DATE)) [ "migrate" "server" "worker" ];
      # Provider settings (forge contract, kernel-prep a2c98b3): on the worker only.
      provider_env_worker_only =
        let p = config.services.agent-kernel.instances.${n}.providers; in
        (env "worker").BEDROCK_CREDENTIALS_MODE == p.bedrock.credentialsMode
        && (env "worker").AWS_REGION == p.bedrock.region
        && ((env "worker").TYPESAFE_BASE_URL or null) == p.typesafe.baseUrl
        && lib.all (part: lib.all (k: !((env part) ? ${k})) [ "BEDROCK_CREDENTIALS_MODE" "AWS_REGION" "TYPESAFE_BASE_URL" ])
             [ "migrate" "bootstrap" "server" ];
      # REQ-482.
      worker_stop_timeout = (sc "worker").TimeoutStopSec == 60;
      hardening = lib.all (p: (sc p).ProtectSystem == "strict" && (sc p).NoNewPrivileges
        && (sc p).PrivateTmp && (sc p).ProtectProc == "invisible" && (sc p).ProcSubset == "pid"
        && !((sc p) ? MemoryDenyWriteExecute)) parts;
      # The flake's own packages run.
      exec = exec "migrate" == "${exe cfgPkg.cli} migrate"
        && exec "bootstrap" == "${exe cfgPkg.cli} bootstrap"
        && exec "server" == exe cfgPkg.server
        && exec "worker" == exe cfgPkg.worker
        && lib.hasSuffix "/bin/agent-kernel-cli" (exe cfgPkg.cli)
        && lib.hasSuffix "/bin/agent-kernel-server" (exe cfgPkg.server)
        && lib.hasSuffix "/bin/agent-kernel-worker" (exe cfgPkg.worker)
        && plain (toString cfgPkg.web) == plain (toString self.packages.x86_64-linux.web);
      # REQ-420: the SSE stream unbuffered, then /api/*, then the web build; 4MB once.
      vhost = lib.hasInfix "reverse_proxy 127.0.0.1:${toString e.port} {\n    flush_interval -1" vhost
        && lib.hasInfix "handle /api/* {\n  reverse_proxy 127.0.0.1:${toString e.port}\n}" vhost
        && lib.hasInfix "root * ${plain (toString cfgPkg.web)}\n" vhost
        && builtins.length (builtins.split "max_size" vhost) == 3
        && lib.hasInfix "max_size 4MB\n" vhost;
    };

  pairConfig = pair.config;
  agentUnits = config: lib.filter (x: lib.hasPrefix "agent-kernel-" x) (lib.attrNames config.systemd.services);

  results =
    builtins.seq pairConfig.system.build.toplevel.drvPath (
      instanceChecks pairConfig "sim" expected.sim
      // instanceChecks pairConfig "live" expected.live
      // {
        # REQ-413, REQ-422: exactly eight units, two users and one vhost per instance, no collision.
        pair_units = lib.sort lib.lessThan (agentUnits pairConfig)
          == lib.sort lib.lessThan (lib.concatMap (n: map (p: "agent-kernel-${n}-${p}") parts) [ "sim" "live" ]);
        pair_users = lib.all (x: pairConfig.users.users ? ${x}) [ "kernel_sim" "kernel_sim_worker" "kernel_live" "kernel_live_worker" ]
          && lib.all (x: pairConfig.users.groups ? ${x}) [ "kernel_sim" "kernel_live" ];
        pair_vhosts = lib.sort lib.lessThan (lib.attrNames pairConfig.services.caddy.virtualHosts)
          == [ "kernel.techmr.org" "live.kernel.techmr.org" ];
        pair_databases = lib.sort lib.lessThan pairConfig.services.postgresql.ensureDatabases == [ "kernel_live" "kernel_sim" ]
          && lib.sort lib.lessThan (map (x: x.name) pairConfig.services.postgresql.ensureUsers) == [ "kernel_live" "kernel_sim" ]
          && lib.all (x: x.ensureDBOwnership) pairConfig.services.postgresql.ensureUsers;
        # REQ-418: no TCP listener; the module leaves the package to the host.
        pair_postgres_socket_only = pairConfig.services.postgresql.enableTCPIP == false;
        pair_assertions_hold = failed pair == [ ];
        # REQ-422: one port for both instances is the module's own assertion.
        shared_port_refused = fails sharedPort "two instances share a port";
        # REQ-439: a missing model reference is an evaluation error; the complete pair is the control.
        missing_model_refused = !(forcesModels missingModel "live");
        complete_models_evaluate = forcesModels pair "live" && forcesModels pair "sim";
        # The rendered models file is byte for byte this JSON (same x86_64 writeText, same store path): the prices are
        # strings and maxOutputTokens a JSON number (architecture 1.6.10).
        models_file_rendered = lib.all (n:
          builtins.unsafeDiscardStringContext pairConfig.systemd.services."agent-kernel-${n}-bootstrap".environment.MODELS_FILE
          == builtins.unsafeDiscardStringContext (toString (pair.pkgs.writeText "agent-kernel-${n}-models.json" ''{"scoring":{"inputPrice":"0.25","maxOutputTokens":1024,"outputPrice":"0.5","reference":"test:scoring"},"student":{"inputPrice":"1","maxOutputTokens":4096,"outputPrice":"2","reference":"test:student"},"teacher":{"inputPrice":"3.5","maxOutputTokens":8192,"outputPrice":"4","reference":"test:teacher"}}''))) [ "sim" "live" ];
        # maxOutputTokens (architecture 1.6.10): required, positive.
        missing_max_output_tokens_refused = !(forcesModels missingMaxTokens "live");
        zero_max_output_tokens_refused = !(forcesModels zeroMaxTokens "live");
        # REQ-417: a secret path in the store, or a relative one, is refused.
        secret_in_store_refused = fails secretInStore "secret path";
        secret_relative_refused = fails secretRelative "secret path";
        bad_instance_name_refused = fails badName "instance name";
        # sim alone: four units, its users, its vhost, no live anywhere.
        sim_only = lib.length (agentUnits simOnly.config) == 4
          && !(simOnly.config.users.users ? kernel_live)
          && lib.attrNames simOnly.config.services.caddy.virtualHosts == [ "kernel.techmr.org" ]
          && failed simOnly == [ ];
        # REQ-561, sim alone.
        sim_only_after_bootstrap = afterBootstrap simOnly.config "sim";
        # A TypeSafe base URL reaches the worker only; null leaves the variable out (checked per instance above).
        typesafe_base_url_worker_only =
          let env = p: typesafeSet.config.systemd.services."agent-kernel-live-${p}".environment; in
          (env "worker").TYPESAFE_BASE_URL == "https://typesafe.example.org/v1"
          && lib.all (p: !((env p) ? TYPESAFE_BASE_URL)) [ "migrate" "bootstrap" "server" ]
          && !(pairConfig.systemd.services.agent-kernel-live-worker.environment ? TYPESAFE_BASE_URL);
        # api-key mode reaches the worker only, as BEDROCK_CREDENTIALS_MODE=api-key; sim keeps its own mode.
        api_key_mode_worker_only =
          let env = p: apiKeyMode.config.systemd.services."agent-kernel-live-${p}".environment; in
          (env "worker").BEDROCK_CREDENTIALS_MODE == "api-key"
          && lib.all (p: !((env p) ? BEDROCK_CREDENTIALS_MODE)) [ "migrate" "bootstrap" "server" ]
          && apiKeyMode.config.systemd.services.agent-kernel-sim-worker.environment.BEDROCK_CREDENTIALS_MODE == "explicit"
          && failed apiKeyMode == [ ];
        # A credentials mode outside the enum is an evaluation error.
        bad_mode_refused = !(builtins.tryEval (builtins.deepSeq badMode.config.systemd.services.agent-kernel-live-worker.environment true)).success;
        # A region outside [a-z]{2}(-[a-z]+)+-[0-9]+ is an evaluation error.
        bad_region_refused = !(builtins.tryEval (builtins.deepSeq badRegion.config.systemd.services.agent-kernel-live-worker.environment true)).success;
        # Story 105 (AD-25 rule 6): invites off by default render nothing on any unit of either instance.
        invites_off_render_nothing = lib.all (n: lib.all (p:
          let env = pairConfig.systemd.services."agent-kernel-${n}-${p}".environment; in
          !(env ? INVITES_ENABLED) && !(env ? INVITES_NOT_BEFORE)) parts) [ "sim" "live" ];
        # On: INVITES_ENABLED=true and the not-before time on live's server only; sim and live's other units unchanged.
        invites_on_server_only =
          let env = n: p: invitesOn.config.systemd.services."agent-kernel-${n}-${p}".environment; in
          (env "live" "server").INVITES_ENABLED == "true"
          && (env "live" "server").INVITES_NOT_BEFORE == "2026-12-13T10:00:00Z"
          && lib.all (p: !((env "live" p) ? INVITES_ENABLED) && !((env "live" p) ? INVITES_NOT_BEFORE)) [ "migrate" "bootstrap" "worker" ]
          && lib.all (p: !((env "sim" p) ? INVITES_ENABLED)) parts
          && failed invitesOn == [ ];
        # REQ-488: live has no anchor date at all.
        live_no_anchor_date = lib.all (p: !(pairConfig.systemd.services."agent-kernel-live-${p}".environment ? ANCHOR_DATE)) parts;
      }
    );

  falseNames = lib.attrNames (lib.filterAttrs (_: v: v != true) results);
in
pkgs.runCommand "check-module-eval"
  {
    passAsFile = [ "json" ];
    json = builtins.toJSON results;
  }
  ''
    cat "$jsonPath"; echo
    ${
      if falseNames == [ ] then
        "touch $out"
      else
        ''echo "module-eval: false: ${lib.concatStringsSep " " falseNames}" >&2; exit 1''
    }
  ''
