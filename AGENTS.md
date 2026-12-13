# Rules for coding agents

This repository is a proof of concept of the atom-model agent kernel, built on Effect 4.2.0 and Drizzle 1.0.0-rc.5. Both are pre-release, so code written from memory is likely wrong. `repos/` holds the exact source of the installed versions. Read it before you write.

## Reading order

Read in this order before writing code that touches Effect or Drizzle:

1. `repos/effect/LLMS.md`: how Effect code is written. Read it before writing any Effect code.
2. Effect source, for the module you are about to use:
   - `repos/effect/ai-docs/src/`: worked examples written for agents.
   - `repos/effect/packages/effect/src/`: core Effect, `Schema`, and the modules `workflow/`, `cluster/`, `ai/`, `ui/` (Effect UI), `http-api/`, `sql/`.
   - `repos/effect/packages/effect/test/`: Effect's own tests, as usage examples.
   - `repos/effect/packages/sql/pg/src/`, `repos/effect/packages/platform/bun/src/`, `repos/effect/packages/opentelemetry/src/`, `repos/effect/packages/vitest/src/`.
   - `repos/effect/packages/ai/amazon-bedrock/src/`, `repos/effect/packages/ai/openai-compat/src/`, `repos/effect/packages/ai/typesafe/src/`: the model providers.
3. Drizzle source:
   - `repos/drizzle-orm/drizzle-orm/src/pg-core/`: PostgreSQL tables, columns and queries.
   - `repos/drizzle-orm/drizzle-orm/src/effect-postgres/` and `repos/drizzle-orm/drizzle-orm/src/node-postgres/`: the drivers.
   - `repos/drizzle-orm/drizzle-kit/src/`: migrations.
4. The architecture: `docs/architecture.md`, the copy of the build contract in this repository.

When the vendored source and a note disagree, the source wins.

## `repos/` is read-only

- `repos/effect` is tag `effect@4.2.0` and `repos/drizzle-orm` is tag `v1.0.0-rc.5`, both squashed git subtrees.
- Never edit, add or delete anything under `repos/`. Never stage a change there.
- Never import from `repos/`, by a relative, absolute or bare path, in any file outside it. Import the installed packages (`effect`, `drizzle-orm`) instead.
- `scripts/check-vendor.ts` enforces both: it fails when a tree differs from its pinned tree object, when anything under `repos/` is uncommitted, when a file imports from `repos/`, or when `.vscode/settings.json` stops excluding `repos/**`.

## The kernel's invariants

Every story is bound by these. AD numbers refer to the architecture.

- **INV-1 (AD-1):** The repository is a new Bun workspace aliased `@kernel/<name>` that ports only the four template parts AD-1 names.
- **INV-2 (AD-2):** Every state change is one typed event that only Record appends, in the same transaction as its projections.
- **INV-3 (AD-3):** The server reaches the kernel only through `Inbox.accept` for the five in messages and through Outbox for the three out messages.
- **INV-4 (AD-4):** Every workflow runs only on the worker, from a definition made through `packages/durable`, and waits on no other workflow.
- **INV-5 (AD-5):** A workflow step returns only ids, counts and tags, records each read of changeable state, never retries, and tolerates a rerun.
- **INV-6 (AD-6):** `packages/agents` and `packages/receipts` contain only Schemas and pure functions.
- **INV-7 (AD-7):** Every model call goes through the model gateway, which records it before and after the provider answers.
- **INV-8 (AD-8):** The gateway ends a run that exceeds its budget limit as `stopped-on-budget` and discards its proposal.
- **INV-9 (AD-9):** Every metered quantity carries one trust label: counted, reported, converted or estimated.
- **INV-10 (AD-10):** A model id appears only in a setting or a bundle version, never in code outside tests.
- **INV-11 (AD-11):** A review's reviewer is the authenticated principal or a named kernel rule, and never its producer.
- **INV-12 (AD-12):** A decision run reads precedents only as of the memory version its bundle pins.
- **INV-13 (AD-13):** Current settings equal the fold of applied operator changes, each storing who, when and why.
- **INV-14 (AD-14):** The kernel's rule functions take events and an `asOf` working day, return values, and import no service.
- **INV-15 (AD-15):** Every event carries the Calendar's working day and a real UTC timestamp.
- **INV-16 (AD-16):** The finance-queue export carries no decision, reason, level, confidence or extracted field.
- **INV-17 (AD-17):** The principal comes from the session, never from a payload field.
- **INV-18 (AD-18):** A failure that crosses a step, a workflow or the gateway becomes a field-free tagged error.
- **INV-19 (AD-19):** No file outside `repos/` imports from it or changes it.
- **INV-20 (AD-20):** The web app shows values and labels as out messages sent them and opens no WebSocket.
- **INV-21 (conventions):** Code, tests and screens use the vocabulary of the architecture's conventions table and none of the words it lists as not used.
- **INV-22 (deferred table):** No story defines a schema or writes code for an item in the architecture's deferred table.
- **INV-23 (one owner per area):** A story changes files only inside the area its ticket names as owned.
- **INV-24 (AD-21):** The kernel answers a question in two steps and hands the analyst only rows that the asker may read.
- **INV-25 (AD-22):** The kernel stores each receipt image once, under the SHA-256 of its received bytes, and never alters it.
- **INV-26 (AD-23):** Nothing under `packages/kernel` or `packages/agents` imports `packages/receipts`, which they read only through the `DomainPack` interface.

## Dependency rule

As AD-23 revised it. `scripts/check-imports.ts` enforces it.

- `apps/*` import `packages/*`. Nothing imports `apps/*` or `repos/`.
- `packages/kernel` imports `domain`, `agents`, `db`, `durable`, `config` and `observability`.
- `packages/agents` and `packages/receipts` import `domain` only.
- `packages/kernel` and `packages/agents` never import `packages/receipts`, tests included. Kernel tests get the receipt pack from `@kernel/test-utils/receiptPack`.
- Every app (`apps/server`, `apps/worker`, `apps/web`, `apps/cli`) and `packages/test-utils` may import `packages/receipts`.
- `packages/sim` imports `domain`, `db` and `receipts`, and never `kernel` or `agents`. Only `apps/worker`, `apps/cli` and `packages/test-utils` import `sim`.

## Commands

Run every recipe through the dev shell: `nix develop -c just <recipe>`.

| Recipe | What it does |
|---|---|
| `just setup` | Sets the git hooks path, installs dependencies from the lockfile |
| `just ci` | Everything the pre-commit hook runs: `checks`, `lint`, `check`, `test`, `test-web`, `test-bun` |
| `just checks` | Repository checks: every `scripts/check-*.ts` |
| `just lint` / `just lint-fix` | Biome check, or Biome with fixes written |
| `just check` | Type check with Effect diagnostics |
| `just test` | Unit tests |
| `just test-web` | Web tests (happy-dom) |
| `just test-bun` | Tests that need the Bun runtime (`*.bun.test.ts`) |
| `just test-integration` | Integration tests (need Docker) |
| `just test-integration-nix` | Integration tests against a PostgreSQL 19 started from Nix in a temporary directory, no Docker (CI) |
| `just test-drill` | The drill from seed to demotion as a process, scaled down: opt-in, slow, needs PostgreSQL; not part of `just ci` |
| `just db-up` / `just db-down` | Start or stop PostgreSQL and the Grafana stack |
| `just db-migrate` | Apply pending migrations |
| `just dev` / `just worker` / `just web` | Run the server, the worker, or the web app's dev server |
| `just cli <name>` | Run a command of the CLI app (`bootstrap`, `migrate`, `receipts`, `day`, `seed`, `drill`) |
| `just seed` | Seed a new simulation database at working day 0 with a judged history and a weak student version awaiting its signature |
| `just drill` | The drill from seed to demotion, through the server |
| `just infra-check` / `just infra-plan` / `just infra-apply <confirm>` | The Alchemy program in `infra/`: type check and tests, dry run, apply (stops unless the confirmation is `provision-kernel-box`). No recipe destroys anything |
| `nix flake check` | Every check of `just ci` as a pure derivation, and the four packages. Slow: iterate with `just ci` |
| `nix run .#refresh-hashes` | Refresh the pinned dependency hashes after `bun.lock` or a `package.json` changed |

`nix flake check` builds for the system it runs on. Only the forge's `nix` runner proves a native x86_64-linux build.
