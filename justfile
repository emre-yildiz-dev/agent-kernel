set dotenv-load

# list available recipes
default:
    @just --list

# set up the dev environment: git hooks, then dependencies from the lockfile
setup:
    git config core.hooksPath .githooks
    bun install --frozen-lockfile

# start PostgreSQL and the Grafana stack, and wait until both are healthy
db-up:
    docker compose up -d --wait

# stop the local services
db-down:
    docker compose down

# apply pending migrations
db-migrate:
    cd packages/db && bunx drizzle-kit migrate

# run the server with reload
dev:
    bun --watch apps/server/src/main.ts

# run the worker with reload
worker:
    bun --watch apps/worker/src/main.ts

# run the web app's dev server
web:
    cd apps/web && bunx --bun vite

# type check with Effect diagnostics
check:
    bunx effect-tsgo tsc -b tsconfig.json

# lint and format check
lint:
    bunx biome check .

# lint and format, writing fixes
lint-fix:
    bunx biome check --write .

# unit tests (no Docker). Vitest runs on Bun everywhere, whether or not Node is installed
test:
    bunx --bun vitest run --project=unit

# web tests (happy-dom)
test-web:
    bunx --bun vitest run --project=web --passWithNoTests

# tests that need the Bun runtime: *.bun.test.ts files (passes when there are none)
test-bun:
    #!/usr/bin/env bash
    set -euo pipefail
    files=$(git ls-files --cached --others --exclude-standard -- '*.bun.test.ts' ':!:repos/**')
    if [ -z "$files" ]; then echo "no *.bun.test.ts files"; exit 0; fi
    bun test $files

# integration tests (need Docker)
test-integration:
    bunx --bun vitest run --project=integration --passWithNoTests

# integration tests against a PostgreSQL 19 started from Nix in a temporary directory (CI; no Docker)
test-integration-nix:
    #!/usr/bin/env bash
    set -euo pipefail
    dir=$(mktemp -d "${TMPDIR:-/tmp}/kernel-pg.XXXXXX")
    stop() { pg_ctl -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$dir"; }
    trap stop EXIT
    # A cancelled or timed-out job is signalled: exit, so the EXIT trap stops the server. pg_ctl starts it in a
    # session of its own, which a signal to the step's process group does not reach.
    trap 'exit 143' INT TERM HUP
    initdb -D "$dir/data" -U kernel --auth=trust --encoding=UTF8 --no-locale >/dev/null
    # TCP on 127.0.0.1 only and no unix socket: jobs share the host, and a socket path can outgrow its limit.
    printf '%s\n' "listen_addresses = '127.0.0.1'" "unix_socket_directories = ''" "fsync = off" >>"$dir/data/postgresql.conf"
    # A free port, asked of the OS. Another job can take it before the server binds it, so try again.
    for attempt in 1 2 3 4 5; do
      port=$(bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)')
      if pg_ctl -D "$dir/data" -l "$dir/server.log" -o "-p $port" -w -t 30 start >/dev/null; then break; fi
      if [ "$attempt" = 5 ]; then cat "$dir/server.log"; exit 1; fi
    done
    createdb -h 127.0.0.1 -p "$port" -U kernel kernel
    echo "PostgreSQL $(postgres --version | awk '{print $3}') on 127.0.0.1:$port"
    export DATABASE_URL="postgres://kernel:kernel@127.0.0.1:$port/kernel"
    just test-integration

# repository checks: every scripts/check-*.ts
checks:
    bun scripts/run-checks.ts

# everything the pre-commit hook runs
ci: checks lint check test test-web test-bun

# seed a simulation database (story 52)
seed:
    just cli seed

# run the drill (story 53)
drill:
    just cli drill

# the drill from seed to demotion as a process, scaled down (story 53; opt-in, slow, needs PostgreSQL)
test-drill:
    DRILL_TEST=1 bunx --bun vitest run --project=integration apps/cli/test/drill.integration.test.ts

# run a command of apps/cli by name: just cli <name> [args]
cli *args:
    bun apps/cli/src/bin.ts {{ args }}

# --- infra: the Alchemy program that creates the box and its DNS records (AD-26). No destroy recipe. ---

# type check and test the provisioning program (no token needed)
infra-check:
    cd infra && bun install --frozen-lockfile && bunx tsc -p tsconfig.json && bun test

# dry run of the provisioning program; reads the token files into its own environment only
infra-plan:
    infra/run.sh plan

# apply the provisioning program; stops unless confirm is provision-kernel-box
infra-apply confirm="":
    infra/run.sh apply "{{ confirm }}"
