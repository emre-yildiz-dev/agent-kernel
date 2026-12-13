# agent-kernel

A proof of concept of the atom-model agent kernel, shown on the receipt case. An employee sends a photo of a receipt; the kernel drives each job through a durable workflow in which agents propose and the kernel's rules and people commit. A student model decides a kind of receipt alone only once that kind is earned: a new student version passes the promotion gate on receipts finance has judged, and an alarm over finance's sampled verdicts demotes a kind whose wrong acceptances climb. Every model call is metered, every number carries its trust label, and every state change is one event in an append-only record. It was written as a take-home case for an AI Product Architect role.

It is a Bun workspace on Effect 4.2.0 (Cluster, durable Workflows, Schema, `effect/ai`, Effect UI) and PostgreSQL 19. [`docs/architecture.md`](docs/architecture.md) is the architecture it was built from; [`AGENTS.md`](AGENTS.md) holds the rules for coding agents and the commands.

The case study behind it, with an interactive drawing of the design, is written up at [An agent kernel, drawn as an atom](https://techmr.org/writing/atom-model-agent-kernel/).

## What runs where

| Part | Folder | What it does |
|---|---|---|
| Kernel | `packages/kernel` | Inbox, Record, Memory, Settings, the model gateway, the rules (gate, alarm, sampling, energy) and the workflows |
| Receipt pack | `packages/receipts` | Everything specific to receipts, behind the `DomainPack` interface; the kernel never imports it |
| Simulation | `packages/sim` | Synthetic receipts and images with their right answers, the scripted provider, simulated finance |
| Server | `apps/server` | HTTP for the five in messages and the record exports; starts workflows, calls no model |
| Worker | `apps/worker` | The only runner of workflows and crons; holds the providers |
| Web | `apps/web` | Effect UI: the employee chat, finance's queue and proposals, the operator console |
| CLI | `apps/cli` | `bootstrap`, `migrate`, `receipts`, `day`, `seed`, `drill` |

A database is in live or simulation mode for its whole life. In simulation the working day advances by an operator change and the scripted provider can answer every model call, so nothing here needs a provider key.

## Setup

You need Nix with flakes, or Bun 1.4.5 and `just` on your own, and Docker for the local PostgreSQL. Every command below runs inside the dev shell: start it once with `nix develop`, or prefix each command with `nix develop -c`.

```sh
git clone https://github.com/emre-yildiz-dev/agent-kernel agent-kernel && cd agent-kernel
nix develop
just setup                      # git hooks, dependencies from the lockfile
cp .env.example .env            # just loads .env
```

In `.env`, set two lines:

```sh
AUTH_SECRET=<the output of: openssl rand -base64 32>
DATABASE_URL=postgres://kernel:kernel@localhost:25432/kernel_sim
```

Then start PostgreSQL (port 25432) and the local Grafana stack, and check the tree:

```sh
just db-up
just ci                         # repository checks, lint, type check, unit, web and Bun tests
```

This public copy is one commit of the forge's main, without its history. It leaves out two folders that exist only on the forge: `repos/`, the vendored source of Effect 4.2.0 and Drizzle 1.0.0-rc.5 that the coding agents read before writing code, and `agent-patterns/`, their notes on how to use it. The checks that read those folders are left out with them: `scripts/check-vendor.ts` and the four pattern tests. `AGENTS.md` still describes the forge's layout, so its reading order points at `repos/`; the installed packages are the same versions.

Bootstrap a simulation database. The bootstrap creates the database named in `DATABASE_URL`, migrates it, fixes its mode, and writes the first settings and the six seed users. The model references are scripted, so no call leaves the machine. A second run in the same mode changes nothing.

```sh
just cli bootstrap --mode simulation \
  --student scripted:receipts-student --student-input 1 --student-output 1 --student-max-output 4096 \
  --teacher scripted:receipts-teacher --teacher-input 1 --teacher-output 1 --teacher-max-output 4096 \
  --scoring scripted:receipts-scoring --scoring-input 1 --scoring-output 1 --scoring-max-output 4096
```

The seed users are the operators `mert.kaya` and `elif.sahin`, the finance users `zeynep.arslan` and `burak.celik`, and the employees `ayse.demir` and `can.yilmaz`. In development they share the password of `SEED_USER_PASSWORD` in `.env` (`kernel-seed-password`); the bootstrap accepts that default only because `.env.example` sets `ALLOW_DEFAULT_SEED_PASSWORD=true`.

Run the three processes, each in its own terminal:

```sh
just dev                        # the server, on port 3000
just worker                     # the worker
just web                        # the web app, on http://localhost:5173
```

## The walk: one receipt from upload to decision

With the server and the worker running, send synthetic receipts as the two employees:

```sh
just cli receipts --count 5
```

It sends the simulation's policy, posts each receipt as a `Job`, and prints one line per receipt, `<receiptNumber> <jobId> accept|reject|handed-off|pending`, then loads the golden set. Receipt numbers are unique in a database, so each later use of the command on the same database takes a prefix of its own (`--prefix SIM2`). Open http://localhost:5173, sign in as `mert.kaya`, and paste a printed job id into the Run trace: the route, the triggers, each run and each metered call with its cost, and the decision.

To walk one receipt through the employee chat instead, write a synthetic receipt to a file and upload it there as `ayse.demir`:

```sh
just cli receipts --prefix IMG --image-out receipt.png
```

It sends nothing; the file's right answer is stored, so the scripted provider can answer for it. A photo of a real receipt has no right answer in simulation; real receipts need a live database and provider keys.

## The drill: from seed to demotion

The drill plays the incident the design describes. A seeded history in which one rare sub-kind is always acceptable lets a weak student version pass the gate at its first look; it is signed. Then simulated days follow in which that sub-kind grows and a quarter of its receipts should be rejected. Finance judges the sampled queue, wrong acceptances accumulate, the alarm fires at a day close and the kernel demotes the kind. The command prints the evidence: the gate's look, energy per decision before and after, the day of the demotion, the version that decided each overturned receipt, and that no setting was loosened.

The drill needs a simulation database on working day 0 where no receipt has been sent, so give it its own. Stop the server and the worker, set `DATABASE_URL=postgres://kernel:kernel@localhost:25432/kernel_drill` in `.env`, run the bootstrap command above again, start `just dev` and `just worker` again, then:

```sh
just drill
```

It seeds about 700 receipts, then plays days of 400 receipts until the demotion (at most 15 days; each wait is bounded by 30 minutes). On the scripted provider a full drill took six to seven minutes on a laptop (two runs on 2026-12-13): the gate passed at the look of 437 with no wrong acceptance, and the kind was demoted on working day 6 or 7. Every job it sent can be opened in the Run trace as `mert.kaya`.

A scaled-down drill runs as a test. It creates its own database on the PostgreSQL of `DATABASE_URL`, spawns its own server and worker, and stays out of `just ci`:

```sh
just test-drill
```

## Where the PoC goes beyond the design

The owner asked for questions in chat after the design was finished and chose to leave the design as it is: an employee or an operator asks about the records in natural language, and the kernel answers in two steps (AD-21). This table lists each sentence that feature stretches. It is the planning architecture's own table, from its Open questions section, which `docs/architecture.md` leaves out.

| Sentence in the design | What the question feature does | Why the rule's purpose still holds |
|---|---|---|
| Four message types come in (H4). | It adds a fifth, `Question`. | The question enters through the one way in, typed and counted. |
| No agent reads the record (H3). | The analyst is handed rows of exports that its asker may read. | The kernel hands them over. Nothing the analyst reads becomes memory or reaches a decider. |
| Four agent identities are used (Terms). | It adds a fifth, the analyst. | The analyst decides no receipt and writes nothing. |
| A model answers alone only where human-judged evidence says it may (the thesis). | The analyst's text reaches a person unreviewed. | An answer is not a decision. It changes no state and is marked as an interpretation. |
| The agent cannot read the cost record (need 03b). | An operator's question can fetch cost rows of receipt work. | The analyst never gets its own metering. Cost rows of other runs are data the operator may read. |

## A second domain pack: refund requests

The receipt is the first domain pack (AD-23). The kernel reads it only through the `DomainPack` interface, so a second use case is a second pack, not a rewrite of the kernel. The one described here is refund requests: a customer asks for money back on an order. Its pack would hold the request's fields (order number, amount with its currency, purchase date, reason); a kind made of the product category, an amount band and the refund policy's clause; the named verifications (the amount against the order, the date against the return window); fixed triggers such as an amount over the limit or an unseen customer; the outcome set (approve, deny) and the error the alarm counts (a wrong approval); the refund policy's Schema; the extractor and decider identities; and the judge's blind form. The gate, the alarm, the sampling, energy and memory would serve it unchanged.

**It is not built.** No Schema, code or test of it exists. The interface was shaped by one example, so a second pack would likely change it.

## Building and checking with Nix

`nix flake check` builds every check of `just ci` as a pure derivation, and the four packages (`server`, `worker`, `web`, `cli`). The workspace is built by Nix from the lockfile, without network, from a fixed-output derivation of its installed dependencies pinned by hash (`nix/deps.nix`, `nix/workspace.nix`). The NixOS module installs nothing at activation, so the impure fallback that AD-25 allows (a source checkout installed at activation) is not in use. After a change to `bun.lock` or a `package.json`, `nix run .#refresh-hashes` updates the pinned hashes.

CI runs on the forge's `nix` runner: `nix flake check`, then the integration tests against a PostgreSQL 19 started from Nix inside the job (`just test-integration-nix`). CI never deploys. Only that runner proves a native x86_64-linux build. CI runs on the Forgejo forge; GitHub is a mirror and runs nothing.

## The box

`nixosModules.default` declares named instances, each with its own server, worker, database and mode. One NixOS box on Hetzner is set up for two. Each is deployed only on the owner's word, so either address may not answer yet:

| Instance | Address | Mode |
|---|---|---|
| `sim` | https://kernel.techmr.org | simulation |
| `live` | https://live.kernel.techmr.org | live, with real providers under a daily spend cap |

Every page but sign-in needs a session, there is no sign-up, and the seed passwords come from secrets on the box, never from `.env.example`.

The server and its four DNS records are created by an Alchemy program in `infra/` (AD-26), a Bun project of its own outside the workspace: one SSH key, one `cx33` server in `hel1` with delete protection on, and A and AAAA records for `kernel` and `live.kernel`. `just infra-check` type-checks and tests it; `just infra-plan` is a dry run; `just infra-apply provision-kernel-box` applies it. Its limits:

- It creates the server and the records only. NixOS is installed with nixos-anywhere and updated with `nixos-rebuild`, from the host configuration, which lives outside this repository.
- It deletes nothing, and no recipe destroys the server or lifts its delete protection.
- Its tokens enter only as environment variables of its own process, read from token files outside the repository, named in `infra/run.sh`; its state lives on the owner's machine (`~/.local/state/agent-kernel/alchemy`). If the state is lost, the next apply adopts the program's own labelled server and key.
- Alchemy 2 is a beta. There are no backups, one box and one worker per instance.

## Invite links

An invite link gives a person who is shown an instance a session without a password. It is off unless the instance turns it on: `invites.enable = true` in the NixOS module (`INVITES_ENABLED=true` on the server, with `PUBLIC_ORIGIN` set).

- **Issuing.** Only the command issues a link; nothing in the application can. It takes `--user <existing name> --label <for whom> --days <1..14>` (default 7), prints the link `https://<domain>/invite#<token>`, the user's role and the expiry, once, and needs the instance's `AUTH_SECRET` (or session-secret credential), `PUBLIC_ORIGIN` and `DATABASE_URL`. Two ways to run it:
  - From a checkout, with those three variables of the instance in the environment: `nix develop -c just cli invite --user <name> --label <who> --days <n>`. `just` splits its arguments on spaces, so quote a label of several words twice: `--label "'Panel B'"`.
  - On the box, which has no `just`: run the packaged CLI the module's units use (its path is in `systemctl cat agent-kernel-<n>-migrate`, ending in `bin/agent-kernel-cli`) as the instance's user, with the secret handed as a credential, so it never enters a shell variable or the history: `systemd-run --pipe --wait -p User=<db> -p LoadCredential=session-secret:<sessionSecretFile> -E HOME=/tmp -E PUBLIC_ORIGIN=https://<domain> -E 'DATABASE_URL=postgresql:///<db>?host=/run/postgresql&user=<db>' <cli path> invite --user <name> --label <who> --days <n>`.

  The token is signed with a key derived from the session secret for invites only and names the instance, the user, the label, when it was issued and when it expires.
- **Using.** The token travels in the URL's fragment, so it reaches no access log, referrer or link preview; the page posts it and clears the address bar. A good link gives a session of 12 hours for that user, never refreshed past; the link can be used again until it expires. A bad, expired or revoked link is refused exactly as a failed sign-in is and counts against the same throttle.
- **Revoking.** Set `invites.notBefore` (`INVITES_NOT_BEFORE`, an ISO time with a zone) to a time after the link was issued and restart the server: every link issued before it is refused. Changing the session secret also ends every link and every session.
- **Logged.** Each use is logged with the user and the label, never the token.

What an invited person does is recorded under that user's name: the record cannot tell it from the owner's own actions. So:

- At most one operator account is invited per instance: two invited operators could confirm each other's changes. The command cannot check this; it says so when the user is an operator.
- The owner does not use an invited account while its link is alive.

## Limits worth knowing

- **Working day.** Every rule counts working days. In live mode a working day is a Monday-to-Friday date in Europe/Istanbul time, numbered from 1 at the bootstrap; an event on a Saturday or a Sunday belongs to the next Monday. Public holidays are not modelled. In simulation the working day advances by an operator change and its date is simulated.
- **Receipt images.** JPEG and PNG only, each side between 256 and 1,568 pixels, at most 3 MB. The chat shrinks a photo before upload; the kernel stores the bytes once and never changes them. Only byte-identical duplicates are found.
- **One company, one policy, one live student version per database.**
- **The field check and the date.** The field check does not reliably refuse a swapped day and month. One real receipt printing 09.12.2026, real scorer typesafe:jev-latest: true values 0.96 to 0.98, swapped date 0.88 against a threshold of 0.90, another currency about 0.80, every other wrong value 0.15 or less. Two other wordings were measured and rejected: (A) a country rule, which confirmed the swap at 0.95; (B) 'a receipt from Türkiye prints the day first', which dropped the true date to 0.87 once. Wording does not close it. Named, not built: also scoring the swapped date and failing when it scores as high as the proposed one. Mitigation today: no kernel or pack rule reads the date (no trigger, band or kind); only the decider reads it, and finance judges from the image.
- **Foreign receipts (architecture 1.6.38).** Measured on 2026-12-13 with real providers on two openly licensed Indonesian receipts (the CORD fixtures) whose numbers and dates are blurred. The receipt number and the tax number came back absent, not invented; the amount and its currency were read right (true amount 0.92 and 0.96, a wrong amount 0.02 or less). Three limits:
  1. The extraction proposal has no way to say that a required field cannot be read. The student invented the blurred date (the field check refused it at 0.20 and 0.25); the teacher's extraction ended `MalformedOutput`; the walk hands off. Only the amount and the date are checked against the image, so an invented merchant name or class is not caught. The teacher marks an unreadable field with an invented marker: it wrote 0001-01-01 as the date and 'UNREADABLE - ...' as the merchant's name and class. The date marker was refused only by accident (the day check builds a JavaScript date, and a year below 100 becomes 19xx); a marker such as 1900-01-01 passes the decode, as did the student's inventions 2019-01-01 and 1970-01-01. The barrier for an unreadable date is the field check, as measured (0.20 to 0.25). The name and class markers pass the decode: on a receipt with a readable date that extraction would be proposed with a marker as the class, which maps to no clause, so there is no kind, and the decider sees the marker in its fields. It is visible, but nothing in the kernel stops on it. The student is the worse case: its inventions look real. Not built, the backlog after the hand-in in this order: (1) an 'unreadable' ending of the extraction that goes to the hand-off; (2) scoring the swapped date. The date stays required.
  2. Another currency is refused by a thin margin in both directions: a foreign total claimed in lira scored 0.74 and 0.81, a lira receipt claimed in euro about 0.80, against a threshold of 0.90.
  3. No foreign receipt with a readable date has been walked to a decision on real providers; the teacher's decision was shown on the student's fields in a probe.
- **Questions (architecture 1.6.40).** A question is planned by a model and answered by the kernel. Four limits:
  1. The planner can only express what the catalogue has. Every export and filter carries a one-line meaning that the planner reads, but there is no state or outcome filter on jobs, so a question about decided or accepted jobs cannot be narrowed to them (see 3). Backlog after the hand-in: an outcome or state filter on jobs; a pure count that may ask for no rows.
  2. A planned filter is the model's reading of the question. The kernel checks only kinds: a kind no job holds is refused as `QuestionPlanningFailed` before anything is fetched, so a made-up kind is a refused question, never a count of zero. A kind the policy names but no job holds yet is refused too. If a question that names no filter still gets a made-up kind, it is refused loudly, not answered.
  3. A spurious but valid filter, such as a level or a purpose the question did not name, stays possible. The answer card's 'Looked up' line shows every filter the kernel applied: that line is the asker's check. One misreading remains: asked 'how many of my receipts were decided?', the planner counts all of them, because there is no state filter; 'Looked up' shows what was counted.
  4. Questions work on Bedrock. Planning runs there without the provider's constrained output: the planned query's schema is over Bedrock's grammar limits, so it is sent as text (about 10 KB), and the kernel's strict decode is the rule. Measured on 2026-12-13 with Claude Opus 5.5, 30 planning calls per probe: 30 of 30 decoded on the final probe. Before the row cap's meaning line, 3 of 30 were refused (a row cap of 0 on a count). A refusal is loud (`MalformedOutput`, the question refused with its tag), and asking again is the remedy; the kernel does not retry.
- **Subscription providers.** The daily cap counts list-price-equivalent amounts, so it can stop calls although nothing is billed. A subscription's request allowance (per 5 hours) is not tracked.

## Licence

MIT: see [LICENSE](LICENSE).
