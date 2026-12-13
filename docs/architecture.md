---
title: "The atom-model agent kernel: PoC architecture on Effect v4"
template: arch-spine
version: 1.6.28
category: delivery
status: final
created: "2026-12-12"
updated: "2026-12-13"
sources:
  - "the design document"
  - "https://effect.website/blog/the-one-weird-git-trick-that-makes-coding-agents-more-effect-ive (read 2026-12-12)"
---

# The atom-model agent kernel: PoC architecture on Effect v4

> **The design says what the kernel must guarantee. This document says, for each guarantee, what enforces it in the PoC: an Effect primitive, PostgreSQL, a repository check, or the kernel's own code. Where Effect gives nothing, it says so.**

This is the planning copy at version 1.6.28, written into the repository when the build ended. It leaves out three parts of the planning copy: the context it inherited, the build order and the open questions. The table of where the PoC goes beyond the design, which stood under the open questions, is in the [README](../README.md#where-the-poc-goes-beyond-the-design).

## Table of Contents

- [Design paradigm and boundaries](#design-paradigm-and-boundaries): components, who owns which data, messages in and out, the receipt walk as a durable workflow, verdicts, promotion and alarm as functions of the record
- [AI and probabilistic boundaries](#ai-and-probabilistic-boundaries): which steps call a model, levels and providers, fallbacks, spend limits, simulation
- [Invariants and decisions](#invariants-and-decisions): AD-1 to AD-26, the rule-to-enforcement map, the Effect concepts used and not used
- [Consistency conventions](#consistency-conventions): one term per thing in code, naming, ids, money, errors
- [Stack](#stack): pinned versions
- [Structural seed and operations](#structural-seed-and-operations): project file structure, processes, data stores, operations
- [Capability map](#capability-map): what each screen needs from the back end, the drill in five beats
- [Explicitly deferred decisions](#explicitly-deferred-decisions): stubs and what is described only

## Design paradigm and boundaries

**Paradigm.** An event-sourced kernel that drives durable workflows. Every state change is one typed event appended to the record. Every other table is a projection of the record or a store the kernel alone writes. Agents are data. Models are called by the kernel only.

### Components and data ownership

| Component | Package or app | Owns (writes) | Reads | Never touches |
|---|---|---|---|---|
| Inbox | `packages/kernel` | Nothing directly. It validates a message and calls Record. | Settings, auth principal | Models |
| Record | `packages/kernel` | `record` schema: events, images. `projection` schema: jobs, ladder, judged pool, energy, queue. | Its own tables | — |
| Workflows | `packages/kernel` | Nothing directly. Every write goes through Record, Memory or Settings. | Record, Memory, Settings, Calendar | The archive |
| Model gateway | `packages/kernel` | Metering events, through Record | Settings (model references, prices, limits), bundles | Memory, archive |
| Memory | `packages/kernel` | `memory` schema: precedents, versions, proposals, reviews. `archive` schema: originals. | Its own tables | — |
| Settings | `packages/kernel` | `settings` schema: operator changes, bundles, price lists, policy versions, the golden set | Its own tables | — |
| Outbox | `packages/kernel` | Nothing. It encodes out messages. | Through Record, Memory and Settings | — |
| Rules | `packages/kernel` | Nothing. Pure functions. | Their arguments | Every service |
| Calendar | `packages/kernel` | Nothing. | The mode and the working day, from settings | — |
| Agents | `packages/agents` | Nothing. Pure functions and Schemas for the identities every pack shares: distiller, analyst. | Their arguments | Everything else |
| Receipt pack | `packages/receipts` | Nothing. Pure functions and Schemas: everything specific to receipts (AD-23). | Their arguments | Everything else |
| Simulation | `packages/sim` | Nothing in the kernel. It sends messages through the server. | Its own truth data, the receipt pack's Schemas | Kernel tables |
| Server | `apps/server` | — | — | Model providers |
| Worker | `apps/worker` | — | — | Inbound HTTP |
| Web | `apps/web` | — | Out messages only | — |

A run owns nothing. A run is one agent identity serving one workflow step. Its input and its proposal live in the record. A scoring-model call is a metered call and not a run.

```mermaid
flowchart LR
  web[apps/web<br/>Effect UI] -->|typed HTTP| server[apps/server]
  cli[apps/cli<br/>seed, drill] -->|typed HTTP| server
  server --> inbox[Inbox]
  server --> outbox[Outbox]
  inbox --> record[(Record)]
  inbox -->|start, key = job id| wf[Workflows]
  worker[apps/worker] --> wf
  wf --> rules[Rules<br/>pure functions]
  wf -->|through DomainPack| pack[Receipt pack<br/>pure data]
  worker -->|provides| pack
  wf --> gateway[Model gateway]
  wf --> record
  wf --> memory[(Memory, archive)]
  wf --> settings[(Settings)]
  gateway --> agents[Agents<br/>pure data]
  gateway -->|metered| providers[Bedrock, OpenCode Go,<br/>scoring model, scripted]
  gateway --> record
  outbox --> record
```

*Dependency direction. Only the gateway reaches a provider. Only Record, Memory and Settings write. The kernel reaches the receipt pack only through the `DomainPack` interface, which the worker provides. The web app sees out messages only.*

### Messages in and out

The unit is a typed message (H4). Eight types exist: the design's seven and `Question` (AD-21). Each is a Schema in `packages/domain`. Payload fields are the builder's choice inside these purposes.

| Direction | Message | Purpose | Who may send or receive |
|---|---|---|---|
| In | `Job` | One receipt image, the policy version, the submitter. | Employee |
| In | `HumanVerdict` | A person rules. Variants: a finance verdict on a receipt, a review of a proposal (precedent, merge, student version), an override. | Finance, operator |
| In | `PolicyVersion` | A new policy text with its clause and band rules. The only writer of the policy: bootstrap seeds the first version, and an operator change cannot set it. | Operator |
| In | `Question` | A question in natural language about the records the asker may see. Not in the design: added for the PoC. | Employee, operator |
| In | `OperatorChange` | A settings change with who, when and why. Variants: propose, confirm as second person, publish a bundle, request a promotion. In simulation only: advance the working day. Publishing a bundle and requesting a promotion travel as operator changes (confirmed by the owner in the ticket session). | Operator |
| Out | `Decision` | Accept or reject, with the reason. Provisional until the payment run. | The submitter |
| Out | `HandOff` | The job left to a person. | The submitter, finance |
| Out | `RecordExport` | A read-only cut of the record for one purpose: finance queue, trace, energy, cost, evals, settings log, memory view, drill view, the update stream of AD-20, and the answer to a question. | By role |

Transport: one HTTP endpoint per in type and one group of read endpoints per out type. The function behind them is `Inbox.accept(message, principal)`. A check asserts that the API has exactly five state-changing kernel endpoints (AD-3).

### The receipt walk as a durable workflow

Workflow `receipt-job@1`. Payload: the job id. Idempotency key: the job id. The Inbox mints the job id for each accepted `Job` message. One job id starts one execution, however often the start is sent. A resent message is a new job, and the duplicate lookup rejects it.

| Walk step | Workflow step name | What the kernel does | Record events |
|---|---|---|---|
| 1 Entry | (server) then `entry` | Decode the `Job`. Store the image by fingerprint. Append the event. Start the workflow. Then look up the fingerprint among earlier jobs. A duplicate ends the job with a reject by rule, reason "duplicate" (settled by the owner, 2026-12-12). | `JobReceived`, `DuplicateChecked` |
| 2 Intake | `intake` | One scoring-model call: is the image a legible receipt? Below the threshold: reject, "unreadable". | `ModelCall*`, `IntakeChecked`, maybe `DecisionIssued` |
| 3 Extraction run | `extract/student` | A run under the extractor identity. Input: the image only. Output: typed fields as a proposal. | `RunStarted`, `ModelCall*`, `RunEnded` |
| 4 Field check | `field-check/student`, then `kind` | Scoring-model probabilities for the amount with its currency, and for the date, against the image. Then band and clause by rule, category by the scoring model. | `ModelCall*`, `FieldChecked`, `KindDerived` |
| 4 Pass-up | `extract/teacher`, `field-check/teacher` | On a failed field check or a student run stopped on budget: rerun at the teacher level. A second failure hands off. | `PassedUp`, then as steps 3 and 4, or `HandedOff` |
| 5 Level | `level` | Read the ladder for this kind and the live student version. Evaluate the fixed triggers: amount over the limit, unseen merchant, policy newer than the version's approval, currency other than the policy's. | `LevelChosen` (level, earned, triggers, shadow) |
| 6 Decision run | `decide/student` or `decide/teacher` | A run under the decider identity. Input: fields, policy text, precedents of the bundle's pinned memory version. Output: accept or reject, reason with a clause, confidence. | `RunStarted` (precedents read), `ModelCall*`, `RunEnded` |
| 7 Reason check | `reason-check/student` or `reason-check/teacher` | Rule: the cited clause exists and the amount in the reason equals the verified amount. Failure at the student level reruns step 6 at the teacher level. Failure at the teacher level hands off. | `ReasonChecked`, maybe `PassedUp`, maybe `HandedOff` |
| 8 Exit | `exit` | Issue the decision or the hand-off. | `DecisionIssued` or `HandedOff` |
| (shadow) | `shadow/decide` | Only when the receipt has a kind and that kind is not earned: the student decides after the exit. A receipt with no kind gets no shadow run. The output is recorded and never used. | Run events with purpose `shadow` |
| 10 Memory | `propose-precedent` | Only when the teacher's proposal says it interpreted an unclear clause. | `PrecedentProposed` |
| 9 Sampling | workflow `day-close@1` | Draw the finance queue for the working day. Evaluate the alarm for each kind. | `QueueDrawn`, later `VerdictReceived`, `DecisionReversed`, `KindDemoted` |
| 11 Energy | none | A projection: the sum of the job's metered calls plus its replay share. | none |

```mermaid
flowchart TD
  A[1 entry] --> B[2 intake]
  B -->|not legible| R1[reject: unreadable]
  B --> C[3 extract at student level]
  C --> D{4 field check}
  D -->|fail| C2[3 extract at teacher level]
  C2 --> D2{4 field check}
  D2 -->|fail| H[hand-off to a person]
  D -->|pass| K[4 derive kind]
  D2 -->|pass| K
  K --> L{5 level}
  L -->|earned, no trigger| S[6 decide at student level]
  L -->|not earned or trigger| T[6 decide at teacher level]
  S --> SC{7 reason check}
  SC -->|fail| T
  SC -->|pass| X[8 exit: decision]
  T --> TC{7 reason check}
  TC -->|fail| H
  TC -->|pass| X
  X -.->|kind not earned| SH[shadow: student decides, unused]
  X -.->|unclear clause| P[10 propose precedent]
```

*The pass-up and the hand-off. A run stopped on its budget follows the same edges as a failed check.*

**The live student version.** One bundle version is live per database: the seeded one until a promotion is signed, then the latest signed one. It serves every student-level run, extraction included. One promotion is for one version: the gate is computed for each kind, and the signature names the kinds that passed. A kind is earned only if the live version passed the gate for it, so signing a new version un-earns every kind that version did not pass. The design is silent here; the owner settled it on 2026-12-12.

**A teacher-level run** renders from the live bundle's instructions and reads its pinned memory version. It uses the teacher's model reference and gets no examples. The design is silent here; the owner settled it on 2026-12-12.

Other workflows, each a definition in `packages/kernel` and a handler in the worker:

| Workflow | Started by | Does |
|---|---|---|
| `replay@1` | `promotion@1`, `distillation@1` | Runs the student path for one judged receipt with a named bundle version: extraction, field check, kind, decision and reason check, all at the student level. Purpose `replay`. It issues nothing. Result tag: `accept`, `reject` or `would-pass-up` (a failed check or a fixed trigger). Fixed triggers in a replay: the amount limit is the named version's own; the unseen-merchant result is the one recorded for the original job; the policy trigger does not fire, and the receipt is replayed under its own policy version. Key: caller id, receipt, version. |
| `promotion@1` | Operator change | Orders each kind's judged receipts from the newest verdict back, leaving out the version's own examples. Starts `replay@1` in bounded batches in that order, without waiting, and polls the record with durable sleeps. After each batch it computes the gate and stops a kind as soon as its answer is known: passed at a look, failed past 3 wrong acceptances, or the pool exhausted. Replays of a batch that finish after the stop are recorded and not counted. Then it waits for the signature and commits the promotion. It replays the live version on the same set where its results are missing. It refuses a promotion past the cap on earned kinds. Key: the promotion id. |
| `distillation@1` | Memory at capacity | Distiller run, citation check (every cited id is one of the originals, and every original is cited; otherwise abandoned as `citation-failed`), replay against a candidate memory version that no live run can read, a person if an outcome changed, commit, originals to the archive. A distiller that returns an empty list of statements declines: the distillation is abandoned with its own trigger, `declined`, not as malformed output, and the layer stays full. Key: the distillation id. |
| `day-close@1` | Cron in live mode. Operator change in simulation. Key: the working day and an attempt number, so a failed close is recorded and the next tick retries it with the next attempt; `QueueDrawn` stays once per day by its own unique key. | Draws the queue, evaluates alarms, demotes. In both modes the day-close cron also starts it for the lowest ended working day that has no `DayClosed`, so a failed start, a failed draw or a failed alarm is caught up, lowest day first. |
| `question@1` | A `Question` message. Key: the question id. | Planning run, query check, fetch through the Outbox, interpreting run, citation check, answer (AD-21). |
| `watchdog` | Cron | Hands off a job with no outcome in three cases. Its walk execution has ended: at once, since nothing can still decide it. Its execution is still running: after the limit, counted from the walk's first step, or from `JobReceived` when no step exists yet. It has no execution at all: the watchdog first starts the walk, and the limit then applies. The one-outcome index of AD-4 keeps each hand-off safe against a late decision. |

### Verdicts, promotion and the alarm, computed from the record

Each is a pure function in `packages/kernel/src/rules`. Each takes the record's events and an `asOf` working day. None calls a model. Projections cache their results and can be rebuilt from the record.

| Function | Input | Result |
|---|---|---|
| `outcome` | A job's issued decision and its finance verdict | Agree, wrong acceptance, or wrong rejection. A disagreement appends `DecisionReversed`. Only a wrong acceptance counts toward the alarm. |
| `judgedPool` | Kind, rolling window | The jobs of that kind that carry a verdict inside the window. |
| `samplingRate` | An earned kind, judged count since it was earned | The burn-in rate, from 25% down to 5%. |
| `drawQueue` | Working day, the day's jobs, rates, queue capacity, the kinds being earned, golden set | Queue items by stratum, in this priority. First, solo acceptances of earned kinds at their rates; they are never cut. Second, teacher-decided acceptances of the kinds being earned, in the capacity left after the first stratum and its mix. The mix is one quarter of all acceptances drawn, in equal thirds: rejections, further teacher-decided receipts, golden receipts; it is never cut. If the first stratum and its mix exceed the capacity, the whole of both is drawn, the second stratum gets nothing, and the draw records by how much the capacity was exceeded. The draw is recorded and never recomputed, with every changeable input it read: capacity, mixed-in share, burn-in rates, the earned kinds and the kinds being earned, the golden set. It considers every decision appended after the previous draw's record position whose working day is at most its own day, so a decision that committed late enters the next draw, under its own day's stratum and rate. It records the position it read up to (`recordPosition`). Positions are given at insert, not at commit, so the draw takes a brief share-row-exclusive lock on the record's events table for its read and its append, as a rebuild does; draws are serialised and appends pause for the draw's milliseconds. It reads up to the position before the first decision stamped with a later working day. Days close in order: a day counts as closed only when its whole close has completed, draw and alarm, which the close marks by appending a keyed `DayClosed` at its end. The catch-up only ever starts the lowest ended day without a `DayClosed`, one day at a time, and the advance in simulation starts its own day's close only when every earlier day is closed. A retry of a close returns the recorded `QueueDrawn` and runs the alarm again. One catch-up function does this; it runs on a cron tick every 5 minutes in both modes, on every advance in simulation, and at the end of every completed close, so a gap heals one day after another at engine speed. In live mode a day therefore closes within 5 minutes of its end at 00:00 Istanbul time. A late decision of day d is drawn with day d's recorded inputs and stratum rules, with no golden items, and with the capacity day d's own items left; as everywhere, the capacity limits only the kinds being earned. |
| `gate` | Bundle version, kind, replay results, verdicts | Population: judged receipts of the kind that the version accepts on replay, from the newest verdict back, without its own examples. The order is fixed before any replay runs. The gate walks that order and stops at the first receipt that lacks the new or the live version's replay result, so a result that arrives later cannot change an answer already known. Three answers: passed at the first look where wrong acceptances are at most 0 in 437, 1 in 636, 2 in 810, 3 in 971; failed as soon as there are more than 3 wrong acceptances, at any size, since no look can then pass; otherwise not enough evidence. The first answer reached is final: a version that passes at a look stays passed, whatever follows in the order. Where a look would pass, the gate compares the receipts walked so far: if the new version has more wrong acceptances there than the live version, the answer is failed. That comparison is per kind and decides only that kind. Tails and bounds come from `rules/stats` (AD-24). |
| `alarm` | Kind, verdicts of the last 5, 10 and 20 working days | Counts only the student's live solo acceptances of that kind decided since the kind was last earned, by a signed promotion or by an override. Older decisions belong to an earlier grant and are left out, so a version that re-earns a kind starts with empty windows. Teacher-decided, golden and replay receipts are left out. Fires when the count of wrong acceptances has a chance under 5% at a true rate of 1% (3 in 60, 4 in 120, 6 in 240). The exact binomial tail is computed, not looked up. |
| `ladder` | Kind, the live student version | Earned if the live version holds a signed promotion for this kind and no later demotion or override took it away. An override can un-earn a kind at any time. An override can restore a kind only if the live version's signed promotion named that kind, so it can undo a demotion and never earn what the gate did not pass. A restoring override loosens a check, so a second operator confirms it; the confirmation is refused, with nothing appended, if a demotion or an un-earning override of that kind was recorded after the proposal or the live version changed since. Both rules follow settings (AD-13). The ladder is a projection of the record, not a setting. |
| `energy` | Job | Computed from the record when the energy export is read; the `energy` projection table stays unfilled in the PoC. The sum of the cost of every metered call with purpose `live` or `shadow` that the job caused, plus its replay share. Distillation energy is reported per kind beside it. A share's rounding remainder goes one micro-USD each to the first decisions in append order, so shares sum to the total. A day's replay energy for a kind with no decision that day is shown as unallocated, never dropped. A call without a provider report is counted beside the sum as unpriced. |
| `loosens` | Setting, old value, new value | Whether the change loosens a check. Each setting declares its direction. |

## AI and probabilistic boundaries

**Deterministic code commits.** A model returns a proposal. A rule or a person turns it into state.

| Probabilistic step | Service | Level | Output Schema | If the output is malformed or the call fails |
|---|---|---|---|---|
| Intake (legible receipt) | `DecisionModel` (scoring model) | — | Probability | Retry on a transient error. Then hand-off. |
| Extraction | `LanguageModel` | Student, teacher on pass-up | Typed fields | Counts as a failed check: rerun at the teacher level, then hand-off. |
| Field check (amount with its currency, date) | `DecisionModel` | — | Two probabilities | Retry. Then hand-off. |
| Category | `DecisionModel` | — | Label from a closed list | Retry. Then hand-off. |
| Question: planning | `LanguageModel` | Analyst setting | One typed query from a closed union | The question is refused with a tag. |
| Question: interpreting | `LanguageModel` | Analyst setting | Text that cites row ids | The rows are shown without text. |
| Decision | `LanguageModel` | By the ladder | Accept or reject, clause id, reason, confidence | As extraction. |
| Precedent proposal | Part of the teacher's decision output | Teacher | Clause id, ruling text | Dropped. The decision stands. |
| Distiller | `LanguageModel` | Teacher | Merged entry: statements, each with source ids | The merge is abandoned. Memory stays full and refuses writes. |

Rules that hold for every row:

- **No tools.** No call passes a toolkit. A provider may fetch structured output through a forced object tool; that tool has no handler and runs nothing.
- **Untrusted text stays in its slot.** The image reaches the extractor and the scoring model only. The decider gets typed fields. Instructions come from the bundle only (H17). The planning run of a question sees no record text at all (AD-21).
- **Confidence is recorded and never read by routing code** (H16). The input type of `rules/routing` has no confidence field.
- **Levels, never model ids.** The kernel names a level for each run. The student's model comes from its bundle. The teacher's model and the scoring model come from settings (AD-10).
- **Retry.** A transient provider error is retried at most twice, with backoff, inside the step. Every attempt is a metered call.
- **Spend limits.** Per run: the budget of H5 (AD-8). Per real UTC day, in both modes: a cap in settings; past it the gateway refuses calls to real providers and jobs hand off. The daily cap is a PoC operations rail, accepted by the owner; the design sets a per-run budget only.
- **Evaluation before a change goes live.** The promotion gate is the evaluation. A bundle change reaches live work only through it (H20, H25).
- **Trace content.** Spans and logs carry ids and tags. Prompts, outputs and images exist in the record only (AD-18).

**Simulation.** The gate needs 437 judged acceptances per kind and the alarm works over days. The PoC therefore runs in one of two modes, fixed per database.

| | Live mode | Simulation mode |
|---|---|---|
| Receipts | Uploaded by a person | Synthetic, generated with their right answers |
| Finance verdicts | Entered by a person | Sent by a simulated finance user from the right answers |
| Working day | Monday to Friday in Europe/Istanbul time, from the real date (AD-15) | Advanced by an operator change |
| Models | Real providers only | Real providers or the scripted provider |
| Screens | No banner | A "simulation" banner on every signed-in screen |

The scripted provider, pinned so that two builders agree:

- **Where the right answers live.** In a `sim` schema of the simulation database. The seed command writes it. Only `packages/sim` reads it. The kernel never does. Unit tests use an in-memory table in its place.
- **How a call finds its answer.** The scripted provider gets the same request a real provider would. A call that carries an image looks the answer up by the image's fingerprint. A decision call looks it up by the receipt number in the typed fields. Every synthetic receipt prints a unique receipt number. The kernel passes nothing extra.
- **How a weak student is expressed.** A scripted model id names an error profile by kind, sub-kind and step. Whether a scripted answer is wrong is a fixed function of model id, step and receipt, so a rerun gives the same answer. A weak student version is a bundle whose model is such an id: the live version's scripted reference with an error profile appended. Kind ids contain a slash, so a profile is parsed from the right: step, then sub-kind, then a kind or `*`. The scripted distiller merges by rule: it returns one statement that joins the originals' rulings in the order given and cites every original.
- **Its numbers.** Token counts are computed from prompt length. They carry the label estimated and the source `scripted`.
- **Where it is wired.** `packages/sim` provides it as a provider layer. Only the worker's composition and `packages/test-utils` import it. The worker does so only in simulation mode.

Simulation code sends messages through the server like any other client.

## Invariants and decisions

"Binds" names components, not epics. "Enforced by" names the mechanism: **Effect**, **PostgreSQL**, **check** (a repository test or script), or **kernel code**.

### AD-1 — A new project on the template's structure and tools
- **Binds:** all
- **Prevents:** inheriting 35 pinned endpoints, test-lane floors and flow lists that guard another product.
- **Rule:** agent-kernel is a new Bun workspace with `packages/*` and `apps/*`, alias `@kernel/<name>`, and the template's tools. Four template parts are ported and trimmed, each with its tests. The cluster wiring and its helpers, which reduce every failure to a tag: `packages/cluster/src`, with `test/durableGuard.test.ts` and its scan. The Bedrock binding: `packages/ai/src/llm/BedrockLive.ts` and the failure handling of `Llm.ts`. The OpenTelemetry wiring with its redacting span processor: `packages/observability/src`. Session authentication without OAuth and email: `packages/auth/src`. Everything else is written new.
- **Why:** owner decision, 2026-12-12.

### AD-2 — The record is one append-only PostgreSQL table
- **Binds:** Record, all writers
- **Prevents:** a state change with no event; an event edited after the fact.
- **Rule:** Record appends typed events and updates their projections in one database transaction. A trigger refuses every UPDATE and DELETE on the events table. No other component writes to the `record` or `projection` schemas.
- **Enforced by:** PostgreSQL (trigger, transaction). Schema types the events. Effect's EventLog is not used: it enforces neither append-only nor readable payloads, and it requires a device identity.
- **Limit:** the PoC has one database role, and that role could drop the trigger. A separate owner role is deferred.

### AD-3 — One way in, one way out
- **Binds:** Inbox, Outbox, server
- **Prevents:** an input that is not counted; an output that is not checked (H4).
- **Rule:** every state change starts as one of five in messages decoded by `Inbox.accept`: the design's four and `Question`. Everything that leaves is one of three out messages encoded by Outbox. The server has no other route to the kernel.
- **Enforced by:** Effect (`Schema` decode at the `HttpApi` boundary). Check: outside sign-in and sign-out, the API holds exactly five endpoints whose method is not GET.

### AD-4 — The kernel drives through durable workflows, one per job
- **Binds:** Workflows, worker, server
- **Prevents:** a job lost in a crash; a job decided twice.
- **Rule:** the server starts workflows and never runs them. The worker is the only runner. `receipt-job@1` is keyed by the job id. Durable work is defined only through `packages/durable`. No workflow waits on another; a parent polls the record with durable sleeps. A job has at most one outcome: a partial unique index on `record.events` over the job id, for the outcome events `DecisionIssued` and `HandedOff`, lets the first to commit win. The losing append fails with a typed `OutcomeExists`, which the walk's exit step and the watchdog treat as done, not as an error. The watchdog interrupts the walk's execution before it hands off, so a slow walk stops spending. `DecisionReversed` is a correction after the outcome, not a second outcome.
- **Enforced by:** Effect (`Workflow` execution id from the idempotency key; activity results stored in PostgreSQL). Check: no value import of `effect/workflow` or `effect/cluster` outside `packages/durable`. Type-only imports are allowed. Two test files are exempt by name, `packages/observability/test/redactingSpanProcessor.test.ts` and `packages/observability/test/loggerCauseRedaction.test.ts`: they build the library's own cluster spans to prove AD-18. The scan scans test folders, lists both by path and fails for any other file.

### AD-5 — The step contract
- **Binds:** Workflows
- **Prevents:** a replayed workflow taking a route the record does not show; a billed call that leaves no trace; content in the engine's tables.
- **Rule:**
  1. A step returns ids, counts and tags only. Content goes to the record.
  2. Every read of state that can change (ladder, settings, bundle version, duplicate and merchant lookups, the sampling draw) happens inside a step, and its result is recorded.
  3. A step has no retry. A rerun at another level is a new step name.
  4. A step first looks in the record for its own end event and returns it if present.
  5. Logical events carry a key built from execution id and step name; a repeat is ignored. Model-call events carry a fresh call id; a repeat is a second billed call and gets its own event.
- **Enforced by:** Effect memoizes a completed step by execution id, name and attempt; by rule 3 the attempt is always the first. Idempotence is kernel code plus a unique index in PostgreSQL.

### AD-6 — An agent is data
- **Binds:** Agents, gateway
- **Prevents:** a run that reaches a tool, the network, a file, the record or another run (need 01a).
- **Rule:** `packages/agents` holds, for each identity, an input Schema, an output Schema and a pure function from input and bundle to a prompt. A domain pack holds its own identities the same way (AD-23). It imports Schema and prompt constructors only. No code runs on a model's behalf: the output is decoded, checked and recorded.
- **Enforced by:** check (import scan of `packages/agents` and of `packages/receipts`; no `Effect`, `Layer`, `Context`, `fetch`, `Bun` or `process`). Effect gives nothing here: the `R` type is not a run-time boundary. Stage 2 of the boundary is deferred.

### AD-7 — The gateway is the only caller of a model, and it meters
- **Binds:** gateway, Workflows
- **Prevents:** an unmetered call; cost reported by a run (H6, needs 03a and 03b).
- **Rule:** only `kernel/gateway` and the scripted provider in `packages/sim` import `LanguageModel` and `DecisionModel` values. For each call it appends `ModelCallStarted`, calls the provider, then appends `ModelCallMetered` with the provider's usage or `ModelCallFailed` with a tag. A started call with no second event is shown as a call without a provider report. So is a response that carries no usage. No agent input type contains spend.
- **Enforced by:** check (import scan). Effect supplies the usage fields and the spans. The meter and the arithmetic are kernel code. One test file is exempt by name: `packages/observability/test/modelSpanRedaction.test.ts` builds a model double that calls no provider, to prove AD-18 on the library's own model spans. The scan lists it by path and fails for any other file.

### AD-8 — The budget stop
- **Binds:** gateway
- **Prevents:** a run that exceeds its limit unnoticed (H5).
- **Rule:** before a call the gateway computes the output cap that the remaining budget buys and passes the provider the smaller of that cap and the model's own maximum output. The maximum is a field of the model reference's price-list entry, seeded by bootstrap with the prices and published with them as a new price-list version by one operator: it is a fact of the model, not a check, so it has no loosening direction. The run budget still bounds the spend. It refuses a call whose prompt alone would exceed the limit. With no tokenizer, that size is an estimate: the text's UTF-8 bytes divided by 4, plus a fixed estimate per image, labelled estimated. Only the stop after the call uses the provider's reported usage. Every call runs under a timeout. After a call, a run over its limit ends as `stopped-on-budget` and its proposal is discarded. A run reads its limit in its input and nothing about its spend.
- **Enforced by:** kernel code, the provider's output cap, and Effect (`Effect.timeout`, interruption). Effect has no budget primitive. Cost: a run can overshoot by the input of its last call.

### AD-9 — Every number carries its trust label
- **Binds:** domain, Record, Outbox, web
- **Prevents:** a converted or estimated number read as a measurement (H24).
- **Rule:** a metered quantity is a value with a label: counted, reported, converted or estimated. Money is an integer count of micro-USD and names its price-list version. Token counts name their source: provider or scripted. Out messages carry the label and every screen shows it.
- **Enforced by:** Effect (`Schema`: the label is a required field of the number type).

### AD-10 — A level maps to a model reference
- **Binds:** gateway, Settings, agents
- **Prevents:** a model id in an agent or a workflow; a student whose model changes past the gate (H12).
- **Rule:**
  1. A model reference is a provider (`bedrock`, `opencode-go`, `typesafe`, `scripted`) and a model id.
  2. The student's model reference is part of its bundle version. A replay of a named version uses that version's reference. Changing it is a new version, which passes the gate.
  3. The teacher's model reference and the scoring model's are settings. One operator changes them by a logged message; no second person is needed (the owner's decision in the ticket session).
  4. The gateway holds every provider layer and picks one per call. A scripted reference is refused in live mode.
  5. A provider's limits stay in its layer (architecture 1.6.40). On Bedrock, a structured-output schema over the provider's counted limits (more than 16 union-typed or more than 24 optional parameters, counted on the schema as the domain gives it) goes in text form: no native output schema; the JSON schema with shared definitions (`$defs` and references, each definition once) follows one fixed sentence as the last system block; the answer is the whole text as one JSON object, one surrounding code fence removed, through the same strict decode, and anything else is `MalformedOutput`. Every schema within the limits goes native, as the provider binding builds it. Measured on 2026-12-13 with Claude Opus 5.5: the analyst's planned query, 30 of 30 decoded.
- **Enforced by:** kernel code and PostgreSQL (the bundle row holds the reference). Effect gives the provider layers. `ExecutionPlan` is not used: it orders fallbacks and cannot route by kind or evidence.

### AD-11 — The reviewer is never the producer
- **Binds:** Memory, Settings, Inbox, Workflows
- **Prevents:** a party approving its own output (need 04b, H8).
- **Rule:** a review row stores the producer and the reviewer. PostgreSQL refuses a row where they are equal. It also refuses a memory entry, a merge or a promotion that has no approving review. A demotion needs no review. An override is a recorded human verdict by an operator. The reviewer is the authenticated principal or a named kernel rule, never a payload field. A bundle is refused if an example's answer has no agreeing finance verdict (H9). Publication resolves each example once into a pair, the input the decider was handed and the issued decision with its reason, and stores the pairs in the version beside the examples' job ids. A run reads its examples from the version and never from the record; the job ids serve the gate, which leaves a version's own examples out. Examples are decider examples; extraction gets none in the PoC. The version that bootstrap writes has no examples. A waiting workflow is woken through the approval helper with the review's id only, then loads that row and verifies it.
- **Enforced by:** PostgreSQL (foreign key, CHECK). Effect's `DurableDeferred` only wakes the workflow: its token carries no identity.

### AD-12 — Memory has versions; a bundle pins one
- **Binds:** Memory, Settings, Workflows
- **Prevents:** a merge that changes live behaviour past the gate (H25); a trace that ends at nothing (H10, H11).
- **Rule:** each commit to memory makes a new memory version. A decision run reads precedents as of the version its bundle pins. A layer at capacity refuses a write and starts `distillation@1`. A merged entry stores, for each statement, the ids of the originals it came from. Every memory entry carries the version that added it and the version that retired it. A run reads the entries live as of its pinned version, so a bundle that pins a version older than a merge still reads the originals. The capacity check counts the entries live in the newest version. A merge retires its originals and copies them, with the merged entry, the review and the replay result, into the `archive` schema. The archive serves the trace. No agent input is built from it.
- **Enforced by:** kernel code and PostgreSQL (capacity check inside the commit transaction; separate schema). Effect gives nothing for the trace.

### AD-13 — Settings change by operator message only
- **Binds:** Settings, Inbox
- **Prevents:** a setting loosened with no trace or by one person (H23).
- **Rule:** current settings are the fold of applied operator changes. A change stores who, when and why. `loosens` says whether it needs a second person. PostgreSQL refuses a confirmation by the proposer. No other code path writes settings. The kernel may compute a suggested value, such as a run budget from the median; only an operator change applies it. The ladder is not a setting: promotion and demotion are record events (AD-14).
- **Enforced by:** PostgreSQL (CHECK), Effect (`Schema`: who and why are required), kernel code (`loosens`).

### AD-14 — Verdicts, gate, alarm, sampling and energy are pure functions
- **Binds:** rules, Record
- **Prevents:** two components computing the same figure differently.
- **Rule:** the functions in `kernel/src/rules` take events and an `asOf` working day and return values. They import no service. Projections store their results and can be rebuilt from the record.
- **Enforced by:** check (import scan of `rules/`).

### AD-15 — Domain time is the working day
- **Binds:** Calendar, rules, simulation
- **Prevents:** a drill that needs two real weeks; simulated figures read as live ones.
- **Rule:** every event carries the working day from the Calendar service and a real timestamp. Windows, burn-in and the rolling pool count working days. A database is in live or simulation mode for its whole life. The working day advances by operator change in simulation only. In live mode a working day is a Monday to Friday date in Europe/Istanbul time, numbered from 1 at the database's bootstrap. An event on a Saturday or a Sunday belongs to the next Monday. Public holidays are not modelled in the PoC; that is a stated limit. Both modes turn a number into a date with one pure function over an anchor date and the Monday-to-Friday rule. In live mode the anchor is the bootstrap's date. In simulation mode it is a date set at bootstrap, and days advance by operator change. The anchor is the date of working day 1; working day 0, the simulation's seed day, is the working date before it, and the function also takes 0 and lower numbers. Screens show the date beside the number in both modes; the simulation banner says the date is simulated. The day close in live mode runs when the working day changes, at 00:00 Istanbul time from Tuesday to Saturday.
- **Enforced by:** kernel code. The cluster keeps the real clock.

### AD-16 — Finance judges blind
- **Binds:** Outbox, web
- **Prevents:** a finance user inferring the decision (H21).
- **Rule:** the finance-queue export has no decision, reason, level or confidence field. It carries the image and an empty form: verdict, kind seen, reason. It carries no extracted field. The queue mixes strata without marking them. The finance role has no `Question` type (AD-21). Finance's review list withholds a precedent proposal until the draw that considered its source job exists and the job is either not in that queue or already judged by finance; the same holds for every source of a merge. So finance never sees a decision on a receipt it may still judge.
- **Enforced by:** Effect (`Schema` of the export) and a role check.

### AD-17 — Three roles; identity comes from the session
- **Binds:** auth, Inbox, Outbox
- **Prevents:** a caller naming itself as another person.
- **Rule:** roles are employee, finance and operator. The principal is read from the session. Each export names the roles that may read it. The Inbox holds one table of the roles that may send each in message, per variant and, for a review, per subject; every handler declares its line there, and a test shows that each variant refuses the other roles. Job: employee. Question: employee, operator. A finance verdict: finance only, because a verdict counts only as a blind judgement. A review of a precedent or of a merge: finance. The signature of a promotion: operator. An override: operator. PolicyVersion and OperatorChange: operator. Seed users: two operators, two finance users, employees.
- **Enforced by:** Effect (`HttpApi` middleware) and PostgreSQL (role CHECK).

### AD-18 — A failure is a tag
- **Binds:** durable, gateway, observability
- **Prevents:** provider text, SQL, prompts or model output in the engine's tables, spans or logs.
- **Rule:** a failure crossing a step, a workflow or the gateway is replaced by a field-free tagged error. The reason goes to a counter and a span attribute as a tag. Content lives in the record only.
- **Enforced by:** kernel code ported from the template (`seal`), and a redacting span processor.

### AD-19 — Vendored sources for coding agents
- **Binds:** all
- **Prevents:** code written from memory against pre-release APIs.
- **Rule:** `repos/effect` and `repos/drizzle-orm` are git subtrees, squashed, pinned to the tags of the installed versions. `AGENTS.md` tells agents to read `repos/effect/LLMS.md` before writing Effect code, to treat `repos/` as read-only reference, and never to import from it. `agent-patterns/` holds short pattern files written from the vendored source. The editor excludes `repos/**`.
- **Enforced by:** check (`check-vendor`: pinned tree, no imports from `repos/`).

### AD-20 — The web app reads out messages only
- **Binds:** web, server
- **Prevents:** a screen that computes a figure or reaches a table.
- **Rule:** the Effect UI app uses the typed client derived from the API. It shows values and labels as sent. Updates arrive as a server-sent event stream, a record export that carries ids only; the screen then refetches the export. Polling is the fallback. The server learns of a new event from a PostgreSQL `NOTIFY` that Record sends inside the append transaction, with ids only, and it listens on its own connection. A missed notification loses nothing: the next refetch or poll reads the record. A notice carries ids only, and each role receives only notices about what its own exports may show. An employee gets notices of their own jobs and their own questions. An operator gets every notice. Finance gets a notice that a queue was drawn, that its own verdict was recorded, or that a proposal awaits its review; it never gets a notice that reveals whether or how a job was decided (AD-16). No WebSocket is opened: a socket from the browser would be a second way in (AD-3).
- **Enforced by:** Effect (`HttpApiClient` types; `HttpApiSchema.StreamSse` is response-only).

### AD-21 — A question is answered by the kernel in two steps
- **Binds:** Inbox, Workflows, gateway, Outbox, agents, web
- **Prevents:** a model that reaches the record by itself; a question that unblinds finance; a model's sentence read as a measurement.
- **Rule:**
  1. A `Question` is a fifth in message, from an employee or an operator. The finance role is refused. It starts `question@1` in the worker; the server calls no model.
  2. The planning run, under the analyst identity, gets the question and the catalogue of queries for the asker's role. It gets no rows and no earlier question or answer. It proposes one typed query from a closed union: an export, typed filters, an optional count or sum, a row cap. The query's Schema states what each export, each filter and the row cap means (architecture 1.6.40): meaning only; orders come from the analyst's instructions.
  3. The kernel checks the query against the catalogue. It adds the asker's own scope: an employee's query reads that employee's jobs only, and the model cannot name a submitter. It runs the query through the Outbox and computes any count or sum itself.
  4. The interpreting run gets the question, the rows and the kernel's figures. It returns text that cites row ids. A kernel rule verifies that every cited id is among the rows.
  5. The answer is a record event and leaves as a record export: the rows and figures with their labels, and the text marked as an interpretation by a model. No figure reaches a screen as a number unless the kernel computed it.
  6. Each question stands alone. No follow-up carries earlier turns.
  7. No code path leads from an answer to a proposal, an example, a verdict or memory.
  8. Calls carry the purpose `question`. Their cost is no part of energy per decision and is reported beside it, per question. The analyst has a run budget, under the daily cap. Its model reference is a setting. The catalogue holds no metering of purpose `question`, so the analyst never reads its own cost.
  9. In simulation mode a real model reference may answer, so the drill can be asked about. The scripted provider answers with a fixed query per keyword and a fixed text, for tests.
  10. The catalogue grows with the build: in phase 2 the asker's jobs and the run trace, then each screen's export as that screen is built.
- **Enforced by:** Effect (`Schema`: the query is a closed union; `HttpApi` middleware refuses the finance role; a durable workflow), kernel code (catalogue check, scope filter, figures, citation check).
- **Limit:** rows hold text from receipts, from model reasons and from finance, so that text can mislead the interpretation. The analyst cannot act on it: it writes nothing and is handed nothing else. This run answers alone and unreviewed, which the design allows a model only on earned kinds; an answer is not a decision and changes no state.
- **Limit (questions, architecture 1.6.40):** a planned filter is the model's reading of the question. The kernel checks it only for kinds: a kind no job holds is refused as `QuestionPlanningFailed` before anything is fetched (a kind the policy names but no job holds yet too), so a made-up kind is a refused question, never a zero. Every filter the kernel applied is shown in the answer's 'Looked up' line, so a spurious but valid filter (a level, a purpose) is visible there. The catalogue has no state or outcome filter on jobs, so 'how many were decided' counts all of the asker's jobs. As measured on 2026-12-13 with Claude Opus 5.5 on Bedrock: before the catalogue's meaning lines, a no-filter question got the made-up kind 'receipt' (now refused by the kernel, and no longer planned in the final probe); before the row cap's meaning line, 3 of 30 planning calls were refused for a row cap of 0 on a count; on the final probe 30 of 30 decoded. A refusal is loud, and asking again is the remedy; the kernel does not retry. Not built, the backlog after the hand-in: a state filter on jobs, and a pure count that asks for no rows.
- **Why:** owner decision, 2026-12-12, after the design was finished.

### AD-22 — The receipt image is stored once and never changed
- **Binds:** Inbox, Record, gateway, Outbox, web, simulation
- **Prevents:** two parties judging different images; an image that anybody, or nobody, can fetch; image bytes in the engine's tables.
- **Rule:**
  1. The Inbox accepts JPEG and PNG whose every side is between 256 and 1,568 pixels: what every party can read, the scoring model's client included. It reads the type from the file's first bytes and the dimensions from the image header, not from what the upload declares, and it decodes nothing. It refuses any other type, any side outside those bounds, and any file over 3 MB (3,000,000 bytes), with a typed error. A refused upload starts no job and is counted.
  2. The image id is the SHA-256 of the received bytes. Record stores the bytes once, in a `bytea` table of the `record` schema, under the same trigger that refuses UPDATE and DELETE. Events hold the id only.
  3. No component alters an image. The extractor, the scoring model, finance, the operator and the submitter get the same bytes.
  4. The chat screen sends a PNG that already meets rule 1 unchanged, byte for byte. It scales every other image to at most 1,568 pixels on its long side and re-encodes it as JPEG before upload; re-encoding also drops a photo's location data. The simulation's synthetic PNGs therefore keep their fingerprint, and the scripted provider still finds their answer. A photo whose short side would then fall below 256 pixels is refused in the chat with a message. The kernel does not rely on that: rule 1 is the limit.
  5. The gateway hands the bytes to a provider as a file part with its media type. It never passes a URL.
  6. An image leaves through one read endpoint, by image id, as part of the record export: a submitter for their own jobs, finance for a job in its queue or one it has judged, an operator for any job.
  7. Image bytes never enter a workflow payload, a step result, a span or a log.
  8. The simulation's synthetic images follow the same rules.
- **Enforced by:** Effect (`HttpApi` multipart decoding and role middleware), PostgreSQL (the fingerprint as primary key; the trigger), kernel code (type and size check).
- **Limit:** the fingerprint finds byte-identical duplicates only; a second photo of the same receipt passes. Text inside an image can mislead the extractor; the decider sees fields only, and the field check compares amount and date with the image. The stored image is the shrunk one, not the camera original.
- **Why:** owner decision, 2026-12-12.

### AD-23 — The receipt is the first domain pack
- **Binds:** domain, agents, receipts, kernel, sim, worker
- **Prevents:** receipt logic inside the kernel, so that a second use case would mean rewriting it.
- **Rule:**
  1. `packages/receipts` holds everything specific to receipts: the item and field Schemas; the kind function (band and clause by rule, the category list for the scoring model); the named verifications (field check, reason check); the fixed triggers; the outcome set (accept, reject), the error the alarm counts (a wrong acceptance) and the outcome a kernel rule issues when it ends a job without a model, for a duplicate or an unreadable image (`ruleOutcome`: reject); the policy Schema; the check of a bundle's values against the current policy (for example that the amount limit is in the policy's currency); the extractor and decider identities; the judge's blind form.
  2. The `DomainPack` interface is declared in `packages/domain`. It is generic in the pack's Schemas. Messages and events that carry pack content are built from the pack's Schemas by generic constructors in `domain`. The record stores that content as JSON that the pack's Schema validates.
  3. `packages/receipts` exports one `DomainPack` value. It imports `domain` only. The interface type is declared in `domain`; the service the kernel reads is declared in `kernel`. The worker and the server each provide that service from the same pack value.
  4. `packages/receipts` also exports the concrete API, built once from `domain`'s generic API constructor and the pack. The server and the web app import that one value, so they cannot build two different APIs. The web app imports `receipts` for its Schemas and the API only.
  5. The pack also holds its default bundle content (instructions, the amount limit of 5,000 TRY, the field-check threshold of 0.90) and a fixture policy for phase 1. Bootstrap writes them as operator changes.
  6. Tests follow the same rule: nothing under `packages/kernel` imports `receipts`, tests included. `packages/test-utils` may import it and hands the pack to kernel tests, as it hands them the scripted provider. The generic walk constructor is also tested against a stub pack.
  7. The kernel reads receipts only through the interface. The walk is built by a generic constructor from the pack. The receipt pack's walk keeps the name `receipt-job@1` and its step names.
  8. The rules for outcome, judged pool, sampling, queue draw, gate, alarm and ladder are generic. Each takes the pack's outcome set and its counted error where it uses them; the sampling rate uses neither. The gate's and the alarm's numbers stay as they are.
  9. Only one pack is built. The README describes a second one: refund requests.
- **Enforced by:** check (import scan: neither `packages/kernel` nor `packages/agents` imports `packages/receipts`), Effect (the pack is a Layer providing one `DomainPack` service; Schemas are values passed to generic constructors).
- **Limit:** the interface is shaped by one example, so a second use case will likely change it. Packs do not cover more than one company or policy, or actions taken after a decision.
- **Limit (field check, architecture 1.6.35):** the field check does not reliably refuse a swapped day and month. One real receipt printing 09.12.2026, real scorer typesafe:jev-latest: true values 0.96 to 0.98, swapped date 0.88 against a threshold of 0.90, another currency about 0.80, every other wrong value 0.15 or less. Two other wordings were measured and rejected: (A) a country rule, which confirmed the swap at 0.95; (B) 'a receipt from Türkiye prints the day first', which dropped the true date to 0.87 once. Wording does not close it. Named, not built: also scoring the swapped date and failing when it scores as high as the proposed one. Mitigation today: no kernel or pack rule reads the date (no trigger, band or kind); only the decider reads it, and finance judges from the image.
- **Limit (foreign receipts, architecture 1.6.38):** measured on 2026-12-13 with real providers on two openly licensed Indonesian receipts whose numbers and dates are blurred: the receipt number and the tax number came back absent and not invented, and the amount and its currency were read correctly (true amount 0.92 and 0.96, a wrong amount 0.02 or less). Three limits showed. First, the extraction proposal has no way to say that a required field cannot be read: the student invented the blurred date, the field check refused it (0.20 and 0.25), and the teacher's extraction ended as `MalformedOutput`, so the walk ends in a hand-off. Only the amount and the date are checked against the image; an invented merchant name or class is not caught by the kernel. The teacher marks an unreadable field with an invented marker: it wrote 0001-01-01 as the date and 'UNREADABLE - ...' as the merchant's name and class. The date marker was refused only by accident (the day check builds a JavaScript date, and a year below 100 becomes 19xx); a marker such as 1900-01-01 passes the decode, as did the student's inventions 2019-01-01 and 1970-01-01. The barrier for an unreadable date is the field check, as measured (0.20 to 0.25). The name and class markers pass the decode: on a receipt with a readable date that extraction would be proposed with a marker as the class, which maps to no clause, so there is no kind, and the decider sees the marker in its fields. It is visible, but nothing in the kernel stops on it. The student is the worse case: its inventions look real. Not built, the backlog after the hand-in in this order: (1) an 'unreadable' ending of the extraction that goes to the hand-off; (2) scoring the swapped date; the date stays required. Second, another currency is refused by a thin margin in both directions: the same amount claimed in lira scored 0.74 and 0.81, a lira receipt claimed in euro about 0.80, against 0.90. Third, no foreign receipt with a readable date has yet been walked to a decision on real providers; the decision step was shown only on the student's fields in a probe.
- **Why:** owner decision, 2026-12-12, during phase 1 of the build.

### AD-24 — Statistics are one tested module
- **Binds:** rules, web, sim
- **Prevents:** two pieces of code computing a tail or a bound differently; a figure in the design that the code does not reproduce.
- **Rule:**
  1. `packages/kernel/src/rules/stats` holds the exact binomial tail and the one-sided Clopper-Pearson upper bound. It uses plain arithmetic in log space, so 971 terms do not underflow, and no library.
  2. The gate and the alarm use only these functions. The gate's four counts stay constants; a test derives each one as the smallest number of judged acceptances at which that many wrong acceptances or fewer has at most a 1.25% chance at a true rate of 1%.
  3. A test reproduces the design's exact figures: the four looks; the alarm counts 3, 4, 5, 6 and 7 for 60 to 300 judged; the 3.0% pass of a student at 1% and the 89.1% pass of a student at 0.2% over the four looks. The design's simulated figures are not part of it.
  4. The evals screen shows, for each kind, the one-sided 95% upper bound on its wrong-acceptance rate over its judged pool, labelled estimated.
  5. No screen shows an error rate across kinds. One would need weighting by each stratum's sampling rate.
- **Enforced by:** kernel code and its tests. Effect gives nothing here.
- **Limit:** the arithmetic assumes independent receipts and one true rate. The judged pool is reused and is not a random sample.
- **Why:** owner decision, 2026-12-12.

### AD-25 — The PoC runs on a NixOS box, built and checked by Nix
- **Binds:** all apps, db, config, the repository
- **Prevents:** a deployment that differs from what CI checked; a secret in the repository or the Nix store; a public demo with default credentials.
- **Rule:**
  1. The repository lives on a forge. `.forgejo/workflows/check.yml` runs on the runner label `nix`: `nix flake check`, then the integration lane against PostgreSQL 19 started from Nix inside the job. CI never deploys.
  2. The flake exports `packages.x86_64-linux` (`server`, `worker`, `web`, `cli`), `nixosModules.default` and `checks`. The checks are pure derivations: lint, type check, unit tests, and the repository checks (vendored tree, import scans, purity scan, endpoint count, statistics).
  3. The Bun workspace builds without network from a fixed-output derivation of its installed dependencies, pinned by hash. bun2nix is the fallback. If neither builds by the end of phase 2, the module installs the workspace from a source checkout at activation; that build is impure and the README says so. The flake overrides Bun to 1.4.5, because nixpkgs ships 1.4.4.
  4. `nixosModules.default` declares named instances. Each has its own server, worker, database, mode and a one-shot migration unit that runs before its server. The box runs two: `sim` at `kernel.techmr.org` on `kernel_sim`, and `live` at `live.kernel.techmr.org` on `kernel_live`. Caddy serves each instance's web build and proxies its API to that instance's server on 127.0.0.1.
  5. Secrets come from sops-nix files: provider keys to the worker only, seed passwords to bootstrap, the session secret to the server. Bootstrap refuses the default seed password of `.env.example` unless `ALLOW_DEFAULT_SEED_PASSWORD=true` is set. Only `.env.example` sets it, for development; the module never does. Model references and prices are non-secret module options. They seed the first bootstrap only; a later change is an operator change on screen (AD-13).
  6. Exposure: every page but sign-in needs a session; there is no sign-up; only ports 22, 80 and 443 are open; PostgreSQL listens on a local socket; Caddy refuses request bodies over 4 MB (4,000,000 bytes). The daily spend cap and the question limits apply in both instances.
  7. Telemetry export is off on the box. Grafana is not deployed.
  8. The server and its DNS records are created by the program of AD-26. The host (`hosts/kernel/*`, disks, network, sops recipients, the flake input and module import, the install with nixos-anywhere) lives in the host configuration repository. Only the forge session writes there. The owner updates the box with `nixos-rebuild switch`.
- **Enforced by:** Nix (pure checks and builds), sops-nix, the NixOS firewall and systemd, kernel code (the refused default password). Effect gives nothing here.
- **Limit:** no backups, one box, one worker per instance. The live instance spends real money under its cap. The forge's runners are configured and not yet proven by a real job.
- **Why:** owner decision, 2026-12-12: the owner decided that the box runs both modes.

### AD-26 — An Alchemy program creates the server and its DNS records
- **Binds:** infra, the box, DNS
- **Prevents:** a server or a record created by hand that nobody can reproduce; a token in the repository or in state; a second server or a deleted one by accident.
- **Rule:**
  1. The program lives in `agent-kernel/infra/`: a Bun project of its own with its own `package.json`, lockfile and `tsconfig`. It is outside the workspace's `packages/*` and `apps/*`, so its dependencies never enter the app's lockfile or its Nix build. It is not part of `nix flake check`; `just infra-check` type-checks it and `just infra-plan` runs a dry run.
  2. It pins `alchemy`, `@alchemy.run/hetzner` and `@alchemy.run/cloudflare` at exactly `2.0.0-beta.88` (published 2026-12-03; peer `effect` `~4.2.0`, matching the workspace). It uses the providers' own resources: the Hetzner `Server` and `SshKey` and the Cloudflare DNS record. No custom resource is written.
  3. It owns six things and nothing else. One SSH key, under an SSH key label set in the Alchemy program. One server, `kernel`: type `cx33`, location `hel1`, image `debian-13`, IPv4 and IPv6 on, label `managed-by=alchemy`, delete protection on. Four Cloudflare records in `techmr.org`, proxied off: A for `kernel` and for `live.kernel` to the IPv4, AAAA for both to `<prefix>::1` of the server's IPv6 /64. It refuses a server or key of those names that does not carry this program's labels; that refusal comes at apply, not in the dry run. After a loss of its state it adopts its own labelled server and key, which is the safer recovery. Before it writes a DNS record it refuses if the name already holds an A or AAAA record with other content, so a name never answers two addresses. If the record listing itself fails, the check counts that as a refusal. It deletes nothing.
  4. Tokens enter only as environment variables of the program's process, `HCLOUD_TOKEN` and `CLOUDFLARE_API_TOKEN`. The `just` recipes read them from token files outside the repository, named in `infra/run.sh`. They also set `CLOUDFLARE_ACCOUNT_ID` from a file named there, because the Cloudflare provider reads environment credentials only with it; the account id is not a secret. A token is never an argument, never printed and never in the repository.
  5. State is Alchemy's local state, with `ALCHEMY_DIR` set to `~/.local/state/agent-kernel/alchemy`, outside the repository. `infra/.gitignore` also lists `.alchemy/`. The program persists no secret value; if a resource would write one, the builder stops and asks.
  6. Its outputs are the server's id, the IPv4, the IPv6 /64 and the host address `<prefix>::1`. They are written to `~/.local/state/agent-kernel/infra-outputs.json`, which holds no secret, for the forge session's nixos-anywhere install.
  7. A builder writes and type-checks the program and never applies it. The orchestrator runs the dry run and then the one apply, after the merge, on the owner's word of 2026-12-12 ("use Hetzner API token to provision with Effect Alchemy"). A destroy, or lifting the delete protection, needs the owner's explicit word for that destroy. The apply recipe stops without a confirmation value, before it reads a token, so a run by mistake does nothing. The repository offers no recipe that destroys the server or lifts its delete protection. The builder runs neither the dry run nor the apply; its own check is `just infra-check`.
- **Enforced by:** Hetzner's delete protection; the program's refusal to adopt; the dry run before the apply; the `.gitignore` and a state directory outside the repository. Effect gives the program's structure through Alchemy; it enforces none of these.
- **Limit:** Alchemy 2 is a beta. The state lives on the owner's machine only; if it is lost, the next apply adopts the program's own labelled server and key. NixOS itself is still installed and updated by the forge session (AD-25 rule 8).
- **Why:** owner decision, 2026-12-12: "use Hetzner API token to provision with Effect Alchemy".

### The design's rules against their enforcement

| Design rule | AD | Effect | PostgreSQL | Check | Kernel code |
|---|---|---|---|---|---|
| A run holds no handles (01a, H17) | 6 | — | — | Import scan | No toolkit passed |
| A run cannot change its limit (01b, H5) | 8, 13 | — | — | — | Limit is a setting |
| A run ends and keeps nothing (02a, H1) | 5 | Step result is a typed value | — | — | Ids and tags only |
| Only the kernel commits (02c, H3) | 2 | — | Trigger, transaction | — | One Record service |
| Every call is metered (03a, H6) | 7 | Usage fields, spans | — | Import scan | Events before and after |
| A run never sees its spend (03b, H5) | 7, 8 | Input Schema has no spend | — | — | — |
| No write to memory without review (04a, H8, H9) | 11 | — | Foreign key | — | Commit path |
| Reviewer is not producer (04b) | 11 | — | CHECK | — | Principal from session |
| Memory is bounded (05a, H11) | 12 | — | Check in the commit | — | Starts distillation |
| Sources stay traceable (05b, H10) | 12 | — | Archive schema | — | Statement-to-source ids |
| Student first only when earned (06a, H13) | 5, 14 | — | — | — | `ladder`, step `level` |
| One way in and out (H4) | 3 | Schema, HttpApi | — | Endpoint count | Inbox, Outbox |
| Settings by operator message (H23) | 13 | Schema | CHECK | — | `loosens` |
| Trust labels (H24) | 9 | Schema | — | — | — |
| Pass-up on stated triggers (H15, H18) | 5 | Memoized step | — | — | `routing` rules |
| Confidence does not route (H16) | — | Routing input Schema has no confidence | — | — | — |
| Bundle pins memory (H12, H25) | 12 | — | Foreign key | — | Read as of version |
| Gate per kind (H20) | 11, 14 | Durable workflow | Review row | — | `gate` |
| Blind mixed queue (H21) | 16 | Export Schema | — | — | `drawQueue` |
| Alarm and demotion (H26) | 14, 15 | Cron, durable workflow | — | — | `alarm` |
| One job, one decision | 4 | Idempotency key | Unique index | — | — |
| Finance judges from the image, never from extracted fields (H18) | 16, 22 | Export Schema | Trigger on the image table | — | Same bytes to every party |
| A run reads only what the kernel hands it (H3) | 6, 21 | Input Schemas; closed query union | — | Import scan | Catalogue check, scope filter |

### The Effect concepts the owner listed, used or not

| Concept | Used for | Not used for |
|---|---|---|
| Schema | Messages, events, proposals, exports, labelled numbers | — |
| Workflow, Activity, DurableClock, DurableDeferred | The walk, promotion, distillation, day close; waking a waiting workflow | Identity of an approver |
| Cluster | The durable engine's storage and single runner; cron | Entities with state: cluster persists messages, never entity state |
| effect/ai (`LanguageModel`, `DecisionModel`, `Prompt`) | Every model call, image parts, structured output, usage | Cost; tools; `Chat` |
| Observability | Spans from effect/ai, kernel metrics, OTLP export | The ledger: energy is computed from the record |
| Scheduling | Bounded retry of transient provider errors; cron | — |
| Concurrency | Fan-out of replays with a bound; a semaphore per provider; interruption on timeout | — |
| Resource management | Database pool and provider clients as scoped layers | — |
| Requirements (`R`, Layer) | Composition, and swapping providers and the engine in tests | A boundary for runs |
| Error management | Tagged errors, sealed at step and gateway | — |
| Testing | `@effect/vitest`, the in-memory workflow engine, `TestClock`, the scripted provider | — |
| State management | Atoms in the web app | Kernel state: all of it is in PostgreSQL |
| Data types | `Option`, tagged unions, integers for money | — |
| Persistence (RateLimiter, CircuitBreaker) | — | Budgets: stores are memory and Redis only |
| Model (`effect/schema/Model`) | — | Tables: Drizzle owns their shape |
| Batching | — | One `decide` call already carries several questions |
| Behaviour | — | No such module in 4.2.0 |
| EventLog | — | The record (AD-2) |

## Consistency conventions

| Concern | Convention |
|---|---|
| Vocabulary | The detailed design's terms, one per thing. Job, run, decision, decision run, decider, level, pass up, hand-off, kind, bundle, gate (promotion only), scoring model, record, memory, archive. Added for the PoC: question, analyst, answer, domain pack. |
| Ladder | Per kind, earned or not. The ladder of H19 is always written "answer ladder". |
| Words not used | Tier, judging run, router. "Gate" for anything but promotion: repository tests are "checks". |
| Job in code | One execution of `receipt-job@1`. Never "run". |
| Run in code | One agent identity serving one workflow step: `RunStarted` to `RunEnded`. Never "execution". |
| Scoring model in code | Effect's `DecisionModel` service. The name `DecisionModel` appears only inside `kernel/gateway`. |
| Purpose | Every run and call names one: `live`, `shadow`, `replay`, `question`. |
| Event names | Past tense, PascalCase: `JobReceived`, `LevelChosen`. One Schema each, in `packages/domain`. |
| Workflow names | `name@major`. Frozen once a database holds an execution. Step names frozen with them. |
| Ids | UUID version 7, branded per kind of thing in the type. Image id: SHA-256 of the bytes. |
| Money | Metered cost: integer micro-USD with a price-list version. A receipt's amount: integer minor units with its currency. No floating point in arithmetic. |
| Sizes | MB means 1,000,000 bytes everywhere: in settings, checks, Caddy and the screens. |
| Time | Real time in UTC for ordering and display. Working day as an integer for every rule. |
| Errors | `Schema.TaggedError`, no fields that hold content. One narrowing point per package boundary. |
| Database | One PostgreSQL schema per owner: `record`, `projection`, `memory`, `archive`, `settings`, `auth`, `cluster`, and `sim` for the simulation's right answers. Repositories live in the component that owns the schema. |
| Mutation | Only Record, Memory and Settings write. Each write is one transaction that also appends its event. |
| Logging | Ids and tags. No cause, prompt, output, image or person's data. |
| Configuration | Environment variables through `packages/config`. Anything a person may change at run time is a setting, not an environment variable. |
| Tests | `*.test.ts` unit, `*.integration.test.ts` with a database. Workflow bodies are tested on the in-memory engine with the scripted provider. |
| Bootstrap | One command creates a database, or accepts one that exists, is migrated and has the same mode. It refuses an existing database of the other mode. On a new database it sets the mode, which never changes, and appends the first settings and the seed users as operator changes by a `bootstrap` principal. A second run in the same mode changes nothing, so the box may run it at every boot. |
| Model ids | In settings or in a bundle version. Never in code, tests excepted. |

## Stack

Versions are the template's, read from its manifests on 2026-12-12 and checked on npm the same day. Effect 4.2.1 exists; 4.2.0 is pinned because it is the version whose source was read.

| Name | Version |
|---|---|
| Bun | 1.4.5 |
| TypeScript | 7.0.2 |
| effect | 4.2.0 |
| @effect/platform-bun | 4.2.0 |
| @effect/sql-pg | 4.2.0 |
| @effect/opentelemetry | 4.2.0 |
| @effect/ai-amazon-bedrock | 4.2.0 |
| @effect/ai-openai-compat (OpenCode Go) | 4.2.0 |
| @effect/ai-typesafe (scoring model) | 4.2.0 |
| @effect/vitest | 4.2.0 |
| @effect/tsgo (type check with Effect diagnostics) | 0.74.1 |
| drizzle-orm, drizzle-kit | 1.0.0-rc.5 |
| PostgreSQL | 19.0 |
| Vitest | 5.1.1 |
| Vite | 8.3.8 |
| Biome | 2.6.8 |
| happy-dom (web tests) | 20.14.5 |
| grafana/otel-lgtm (local traces, metrics, logs; not on the box) | untagged in the template; pin a tag at setup |
| just | from the nix dev shell |
| Nix flake on nixos-unstable, with Bun overridden to 1.4.5 | as pinned by `flake.lock` |
| Caddy, sops-nix, nixos-anywhere | from nixpkgs and the config repository |
| alchemy, @alchemy.run/hetzner, @alchemy.run/cloudflare (in `infra/` only) | 2.0.0-beta.88 |
| @effect/platform-bun, @effect/platform-node (in `infra/` only, peers of alchemy) | 4.2.0 |
| @distilled.cloud/cloudflare (in `infra/` only, called by the DNS refusal) | 1.0.0-rc.23 |
| Forgejo runners (label `nix`) | the forge's, configured in the host configuration repository |
| Hetzner box | x86_64, 4 vCPU, 8 GB; builds run on it |

Effect UI is `effect/ui` inside `effect@4.2.0`. Its only authority is `repos/effect/packages/effect/src/ui/`.

## Structural seed and operations

### Project file structure

Approved by the owner on 2026-12-12. agent-kernel is a subfolder with its own git repository. The planning documents stay outside the repository.

```text
agent-kernel/                   the repository
   ├─ AGENTS.md                 rules for coding agents: vendored sources, reading order, the kernel's invariants
   ├─ CLAUDE.md                 one line: @AGENTS.md
   ├─ README.md                 what it is, how to run the walk and the drill, where the PoC goes beyond the design
   ├─ package.json              Bun workspaces: packages/*, apps/*
   ├─ bunfig.toml  biome.json  vitest.config.ts
   ├─ tsconfig.base.json  tsconfig.json  tsconfig.build.json  tsconfig.effect.json
   ├─ justfile                  setup, db-up, db-migrate, dev, worker, web, check, lint, test, test-integration, ci, seed, drill
   ├─ docker-compose.yml        postgres 19.0, grafana/otel-lgtm
   ├─ flake.nix                 dev shell; packages, nixosModules.default and checks (AD-25)
   ├─ nix/                      package derivations, the node_modules fixed-output derivation, the NixOS module
   ├─ .forgejo/workflows/       check.yml: nix flake check, then the integration lane
   ├─ infra/                    the Alchemy program (AD-26): its own package.json and lockfile, outside the workspace
   ├─ .githooks/pre-commit      lint, type check, unit tests, repository checks
   ├─ .vscode/settings.json     excludes repos/**
   ├─ repos/                    vendored upstream source, read-only (git subtree, squashed)
   │  ├─ effect/                tag effect@4.2.0
   │  └─ drizzle-orm/           tag v1.0.0-rc.5
   ├─ agent-patterns/           short pattern files written from repos/effect: schema, workflow, ai, http-api, ui, testing
   ├─ scripts/                  check-vendor, check-agents-pure (agents and receipts), check-imports, check-inbox
   ├─ docs/
   │  └─ architecture.md        written when the build ends: this document without Context, build order and Open questions
   ├─ packages/
   │  ├─ domain/                contracts only, no runtime logic
   │  │  └─ src/                ids, numbers (labelled), messages/in, messages/out, events, api, errors
   │  ├─ config/                environment parsing
   │  ├─ db/                    Drizzle schemas by owner, migrations (the triggers are hand-written), the Db layer
   │  ├─ durable/               cluster wiring, defineStep, defineWorkflow, defineCron, defineApproval, durableSleep, seal (ported)
   │  ├─ observability/         OpenTelemetry wiring, redacting span processor (ported), kernel metrics
   │  ├─ auth/                  users, three roles, sessions (ported and trimmed)
   │  ├─ agents/                shared identities as data: input and output Schemas, prompt renderers
   │  │  └─ src/                distiller, analyst; reviewer by name only
   │  ├─ receipts/              the first domain pack: item and field Schemas, kind function, checks,
   │  │                         fixed triggers, outcome set, policy Schema, extractor and decider, blind form
   │  ├─ kernel/
   │  │  └─ src/
   │  │     ├─ rules/           pure, generic functions: routing, sampling, gate, alarm, energy, loosens
   │  │     ├─ record/          append with projections, exports
   │  │     ├─ gateway/         model gateway, provider layers, meter, budget, price list
   │  │     ├─ memory/          precedents, versions, proposals, reviews, archive
   │  │     ├─ settings/        operator changes, bundles, price lists
   │  │     ├─ inbox/           accept(message, principal)
   │  │     ├─ outbox/          decisions, hand-offs, record exports
   │  │     ├─ calendar/        the working day
   │  │     └─ workflows/       receipt-job, replay, promotion, distillation, day-close, question, watchdog
   │  ├─ sim/                   synthetic receipts and images, scripted provider, simulated finance, drill script
   │  └─ test-utils/            a fresh database per test file, fixtures
   └─ apps/
      ├─ server/                HTTP transport for inbox and outbox, sign-in, storage-only workflow client
      ├─ worker/                the only runner: workflow handlers, crons, providers
      ├─ web/                   Effect UI: employee chat, finance queue, operator console
      └─ cli/                   seed, drill, day
```

Dependency rule: `apps/*` import `packages/*`. `packages/kernel` imports `domain`, `agents`, `db`, `durable`, `config`, `observability`, and never `receipts`. `packages/agents` and `packages/receipts` import `domain` only. `packages/sim` imports `domain`, `db` and `receipts`, and never `kernel` or `agents`. Every app (`apps/server`, `apps/worker`, `apps/web`, `apps/cli`) and `packages/test-utils` may import `receipts`; only `apps/worker`, `apps/cli` and `packages/test-utils` import `sim`. Nothing imports `apps/*` or `repos/`. During the build, `AGENTS.md` names this document by its path in the parent folder.

The blog post vendors Effect's `main` branch. This project pins the tag of the installed version instead, as the template does, so the source an agent reads is the source that runs.

### Processes and environments

| Process | Role |
|---|---|
| `apps/server` | Port 3000. Decodes in messages, encodes out messages, starts workflows. Calls no model. |
| `apps/worker` | The single runner. Runs workflows and crons. Holds provider credentials. One instance. |
| `apps/web` | Vite dev server. Talks to the server only. |
| PostgreSQL 19.0 | One instance. One database per mode: `kernel_live`, `kernel_sim`. |
| grafana/otel-lgtm | Local traces, metrics and logs over OTLP. |

Two environments. The owner's machine with Docker Compose, for building. The NixOS box at `kernel.techmr.org` and `live.kernel.techmr.org`, for showing (AD-25). The server and its DNS records are created by an Alchemy program (AD-26).

### Core entities

Names and relationships only. Columns belong to the builder.

```mermaid
erDiagram
  JOB ||--o{ EVENT : "is described by"
  JOB ||--o{ RUN : "causes"
  RUN ||--o{ MODEL_CALL : "makes"
  JOB ||--o| DECISION : "gets"
  JOB ||--o| VERDICT : "may carry"
  JOB }o--|| KIND : "has"
  JOB }o--|| IMAGE : "shows"
  BUNDLE_VERSION ||--o{ RUN : "serves"
  BUNDLE_VERSION }o--|| MEMORY_VERSION : "pins"
  MEMORY_VERSION ||--o{ PRECEDENT : "holds"
  PROPOSAL ||--o{ REVIEW : "gets"
  PRECEDENT }o--|| REVIEW : "was approved by"
  MERGED_STATEMENT }o--o{ ARCHIVED_PRECEDENT : "cites"
  KIND ||--o{ LADDER_CHANGE : "is earned or demoted by"
  JOB }o--|| POLICY_VERSION : "is decided under"
  GOLDEN_RECEIPT }o--|| KIND : "has a known"
  OPERATOR_CHANGE ||--o| SETTING : "sets"
  PRICE_LIST ||--o{ MODEL_CALL : "prices"
```

### Operations

- **Checks before a commit:** lint, type check with Effect diagnostics, unit tests, and the four repository checks (vendored tree, agents are pure, import scans, endpoint count).
- **Before a bundle goes live:** the promotion gate. No other path.
- **Cost envelope:** live mode runs a handful of real receipts. Replays and the drill use the scripted provider unless the owner switches. The daily cap in settings stops real spend.
- **CI:** the forge's `nix` runners run `nix flake check` and the integration lane on every push to `main` and every pull request. CI never deploys.
- **Backups, scaling, service levels:** none. One box, one worker per instance.
- **Telemetry:** spans from effect/ai and the kernel's metrics (calls, tokens, cost, pass-ups, hand-offs, budget stops) go to the local Grafana stack on the owner's machine. Export is off on the box. They mirror the record and are never its source.

## Capability map

### What each screen needs from the back end

| # | Screen | Role | Needs | Module | ADs |
|---|---|---|---|---|---|
| 1 | Employee chat | Employee | Send a `Job` with an image. A thread of the employee's jobs with status, `Decision` or `HandOff`. Ask a question about their own receipts and decisions; the answer card shows the kernel's rows and the model's interpretation. The composer shrinks a photo before upload and shows a refused type or size. | inbox, outbox, workflows | 3, 4, 17, 20, 21, 22 |
| 2 | Finance queue | Finance | The blind queue export with images. Send a verdict with the kind seen and a reason. Proposals awaiting review; send a review. | outbox, inbox, memory | 11, 16, 17, 22 |
| 3 | Run trace | Operator | One job's events in order: route, triggers, runs, calls with cost, verdict. | record | 2, 5, 9, 22 |
| 4 | Energy | Operator | Energy per decision by working day, kind, level and purpose. Human minutes beside it. Labels. | rules, record | 9, 14 |
| 5 | Cost | Operator | Calls and runs by identity, model and provider: tokens, money with price-list version, budget stops, calls without a provider report. | record, gateway | 7, 8, 9 |
| 6 | Evals | Operator | Per bundle version and kind: judged pool, replay result, the look passed, signer, ladder state, alarm state, and the 95% upper bound on the wrong-acceptance rate. Per working day, finance's agreement with the known answers of the golden receipts it judged, and the number of golden receipts whose derived kind differs from their known kind (H14), both labelled counted. Request a promotion; sign one. | rules, settings, workflows | 11, 14, 24 |
| 7 | Agents' settings | Operator | Current settings and their change log. Bundles and versions, each with its model. The teacher's and the scoring model's provider and model. Propose a change; confirm as second person. | settings, inbox | 10, 13 |
| 8 | Memory | Operator; finance for the permanent part | Permanent: precedents by kind against capacity, memory versions, merges with statement-to-source trace, the archive. Temporary, operator only: the input one run was handed, from the record. | memory, record | 12 |
| 9 | Incident drill | Operator | A read-only story of the drill: working day, energy per decision, judged sample, alarm, demotion. The drill is started from the command line. | rules, record, sim | 14, 15 |

Layout, components and every screen state follow the UX contracts, `DESIGN.md` and `EXPERIENCE.md`, which are kept with the planning material outside this repository; the mockups follow them. Screens 3 to 9 are tabs of one operator console. Its composer takes a question about any export in the console, answered as in the employee chat (AD-21). The finance queue has no question box. No chart library is added: tables, and small SVG lines drawn in the view.

### The drill, in five beats

1. The seed loads a judged history in which one sub-kind is rare and every one of its receipts is acceptable.
2. A student version that accepts every receipt of that sub-kind passes the gate at the first look and is signed.
3. Simulated days follow in which the sub-kind grows and a quarter of its receipts should be rejected. Energy per decision falls.
4. Simulated finance judges the mixed queue. Wrong acceptances accumulate.
5. The alarm fires. The kernel demotes the kind. The trace shows which version decided and the settings log shows no change.

## Explicitly deferred decisions

Not built. No schema is defined for any of these.

| Deferred | Design reference | What exists instead | Revisit when |
|---|---|---|---|
| Stage 2 of the boundary: one untrusted step in an ephemeral Incus instance | Brainstorm 9.1 | AD-6. The gap of need 01 is stated. | An agent must execute code. |
| Alchemy for the host's own configuration | AD-26 | Alchemy creates the server and the DNS records only. NixOS is installed with nixos-anywhere and updated with `nixos-rebuild` (AD-25). | Several boxes must be managed. |
| Backups and a second box | AD-25 | None. | The PoC must keep data. |
| Carve-out of a failing group as its own kind | H26 | Demotion of the whole kind. | After the drill runs. |
| Shadow period before a version goes live | H20 | Not built. A signed version goes live at once. | A second version is promoted. |
| Burn-in decay as a curve | H21 | A three-step function: 25% until 300 judged since the kind was earned, 10% until 600, then 5%. | Finance time is measured. |
| Double judging | H19 | Nothing. | Finance has two real users. |
| Golden set refresh | H21 | A fixed seeded set. | — |
| Rolling window pruning, record retention | H26, H3 | The window is a filter. Nothing is deleted. | Storage matters. |
| Deletion required by law | H10 | Nothing. | Legal names a period. |
| Confidence calibration | H16 | Recorded, never read. | Enough verdicts exist. |
| A model run under the reviewer identity | Terms | The identity is named only, with no Schema and no prompt. Reviews are by rule or by a person. | A write class needs a model reviewer. |
| A fixed rule as the first rung of the answer ladder | H19 | An example needs a finance verdict. | A policy clause is written as a rule. |
| A screen for overrides | H26 | The message variant and its test. The evals tab shows overrides in the ladder's history. | — |
| A separate database role that owns the record | H3 | One role. The trigger refuses UPDATE and DELETE. | The PoC leaves one machine. |
| Follow-up questions that use earlier turns | AD-21 | Each question stands alone. | The planning run can be given turns that hold no record text. |
| Questions from finance | H21 | The role has no question type. | Blindness can be shown to hold for judged items. |
| PDF, HEIC and WebP receipts | AD-22 | Refused with a message in the chat. WebP left on 2026-12-12: the scoring model's client reads JPEG and PNG only. | E-invoices must be decided, or a provider reads WebP. |
| Finding a second photo of the same receipt | H22, cause 9 | Byte-identical duplicates only. Resubmissions stay visible in the record. | Employees adapt. |
| A second domain pack | AD-23 | Described in the README: refund requests. | A second use case is chosen. |
| Packs for more than one company or policy, and actions after a decision | AD-23 | One company, one policy. Decisions are the only outcome. | A use case needs them. |
| Payment run | Assumption 2 | Decisions stay provisional. | — |
| Sign-up, password reset, OAuth | — | Seeded users. | — |
| More than one company or policy | Assumption 1 | One. | — |
