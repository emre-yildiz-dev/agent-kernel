/**
 * Real `trace` exports for the run trace's tests (story 33): copied from the server on a simulation database
 * (`kernel_s33_trace3`, a scoring model that fails the amount), decoded through the API's own Schema, so a fixture the
 * server could not send fails here first.
 *
 * - `passUpTrace`: the student's field check fails, the job is passed up, the teacher's field check fails, hand-off.
 * - `decidedTrace`: the teacher decides (accept), the student shadows.
 */
import { Schema } from "effect";
import { JobsExport, TraceExport } from "../src/page/trace/queries.js";

export const passUpTraceJson = {
  _tag: "trace",
  jobId: "01a26cee-76f6-7155-8ce3-4ab4aa3201d1",
  entries: [
    {
      eventId: "01a26cee-76f8-761c-9ac7-c9259a99f2af",
      at: "2026-12-13T01:04:57.080Z",
      workingDay: 0,
      event: "JobReceived",
    },
    {
      eventId: "01a26cee-7a52-7553-ba8f-d5699090a575",
      at: "2026-12-13T01:04:57.938Z",
      workingDay: 0,
      event: "DuplicateChecked",
      step: "entry",
    },
    {
      eventId: "01a26cee-7a6b-7454-acfc-c4d9b60fd61c",
      at: "2026-12-13T01:04:57.963Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "intake",
      callId: "01a26cee-7a6a-7786-9154-92de2c4cdd99",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-scoring+*/*/amount@30",
      },
    },
    {
      eventId: "01a26cee-7a72-7718-8196-f038c30e88a6",
      at: "2026-12-13T01:04:57.970Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "intake",
      callId: "01a26cee-7a6a-7786-9154-92de2c4cdd99",
      purpose: "live",
      inputTokens: {
        value: 12,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 14,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 3,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7a76-768d-b028-97d43139fabc",
      at: "2026-12-13T01:04:57.974Z",
      workingDay: 0,
      event: "IntakeChecked",
      step: "intake",
      score: {
        value: 0.97,
        label: "counted",
      },
      threshold: {
        value: 0.8,
        label: "counted",
      },
      passed: true,
    },
    {
      eventId: "01a26cee-7abe-76dc-a757-d0070ddbd63f",
      at: "2026-12-13T01:04:58.046Z",
      workingDay: 0,
      event: "RunStarted",
      step: "extract/student",
      runId: "01a26cee-7abb-7496-bc58-4abf8c47a2be",
      identity: "extractor",
      level: "student",
      purpose: "live",
      budgetLimit: {
        value: 50000,
        label: "counted",
      },
    },
    {
      eventId: "01a26cee-7ac7-748d-bbc7-d3554423abef",
      at: "2026-12-13T01:04:58.055Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "extract/student",
      runId: "01a26cee-7abb-7496-bc58-4abf8c47a2be",
      callId: "01a26cee-7ac4-7356-8781-ade61fb904ab",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-student",
      },
    },
    {
      eventId: "01a26cee-7ad7-7453-a8c5-166b969e4c75",
      at: "2026-12-13T01:04:58.071Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "extract/student",
      callId: "01a26cee-7ac4-7356-8781-ade61fb904ab",
      purpose: "live",
      inputTokens: {
        value: 67,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 49,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 78,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7adc-7269-90ab-3a3f208fa0d1",
      at: "2026-12-13T01:04:58.076Z",
      workingDay: 0,
      event: "RunEnded",
      step: "extract/student",
      runId: "01a26cee-7abb-7496-bc58-4abf8c47a2be",
      identity: "extractor",
      level: "student",
      purpose: "live",
    },
    {
      eventId: "01a26cee-7b0d-77ff-b847-3426ec605093",
      at: "2026-12-13T01:04:58.125Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "field-check/student",
      callId: "01a26cee-7b0a-76a2-9fa1-726d384d9c6f",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-scoring+*/*/amount@30",
      },
    },
    {
      eventId: "01a26cee-7b18-7408-8cf0-6077bf3ff5e3",
      at: "2026-12-13T01:04:58.136Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "field-check/student",
      callId: "01a26cee-7b0a-76a2-9fa1-726d384d9c6f",
      purpose: "live",
      inputTokens: {
        value: 34,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 25,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 6,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7b1f-71eb-80cb-f78673a8a3db",
      at: "2026-12-13T01:04:58.143Z",
      workingDay: 0,
      event: "FieldChecked",
      step: "field-check/student",
      runId: "01a26cee-7abb-7496-bc58-4abf8c47a2be",
      level: "student",
      scores: [
        {
          field: "amount",
          score: {
            value: 0.4,
            label: "counted",
          },
        },
        {
          field: "date",
          score: {
            value: 0.95,
            label: "counted",
          },
        },
      ],
      threshold: {
        value: 0.9,
        label: "counted",
      },
      passed: false,
    },
    {
      eventId: "01a26cee-7b2b-772e-a018-610f131360d6",
      at: "2026-12-13T01:04:58.155Z",
      workingDay: 0,
      event: "PassedUp",
      step: "extract/teacher",
      trigger: {
        _tag: "CheckFailed",
        check: "field-check",
      },
    },
    {
      eventId: "01a26cee-7b5c-76f7-bbbf-0d0cdb9639de",
      at: "2026-12-13T01:04:58.204Z",
      workingDay: 0,
      event: "RunStarted",
      step: "extract/teacher",
      runId: "01a26cee-7b5a-71e2-94fa-76721f3b3672",
      identity: "extractor",
      level: "teacher",
      purpose: "live",
      budgetLimit: {
        value: 50000,
        label: "counted",
      },
    },
    {
      eventId: "01a26cee-7b68-75e9-831c-a71e850aecac",
      at: "2026-12-13T01:04:58.216Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "extract/teacher",
      runId: "01a26cee-7b5a-71e2-94fa-76721f3b3672",
      callId: "01a26cee-7b66-7758-a4cc-b3f7bb6812fc",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-teacher",
      },
    },
    {
      eventId: "01a26cee-7b74-7703-9cdf-d6e13a7d3f4c",
      at: "2026-12-13T01:04:58.228Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "extract/teacher",
      callId: "01a26cee-7b66-7758-a4cc-b3f7bb6812fc",
      purpose: "live",
      inputTokens: {
        value: 67,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 49,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 936,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7b7b-7608-95b1-ea88d9490535",
      at: "2026-12-13T01:04:58.235Z",
      workingDay: 0,
      event: "RunEnded",
      step: "extract/teacher",
      runId: "01a26cee-7b5a-71e2-94fa-76721f3b3672",
      identity: "extractor",
      level: "teacher",
      purpose: "live",
    },
    {
      eventId: "01a26cee-7baa-71df-a8da-81f41c814ab3",
      at: "2026-12-13T01:04:58.282Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "field-check/teacher",
      callId: "01a26cee-7ba7-72bb-9ac6-1664119d25ed",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-scoring+*/*/amount@30",
      },
    },
    {
      eventId: "01a26cee-7bb7-743a-9cc4-d258ca414a4f",
      at: "2026-12-13T01:04:58.295Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "field-check/teacher",
      callId: "01a26cee-7ba7-72bb-9ac6-1664119d25ed",
      purpose: "live",
      inputTokens: {
        value: 34,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 25,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 6,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7bc0-776e-957d-21e3d572a840",
      at: "2026-12-13T01:04:58.304Z",
      workingDay: 0,
      event: "FieldChecked",
      step: "field-check/teacher",
      runId: "01a26cee-7b5a-71e2-94fa-76721f3b3672",
      level: "teacher",
      scores: [
        {
          field: "amount",
          score: {
            value: 0.4,
            label: "counted",
          },
        },
        {
          field: "date",
          score: {
            value: 0.95,
            label: "counted",
          },
        },
      ],
      threshold: {
        value: 0.9,
        label: "counted",
      },
      passed: false,
    },
    {
      eventId: "01a26cee-7bcb-763b-bd35-01331b98ffa2",
      at: "2026-12-13T01:04:58.315Z",
      workingDay: 0,
      event: "HandedOff",
      step: "field-check/teacher",
      trigger: {
        _tag: "CheckFailed",
        check: "field-check",
      },
    },
  ],
  summary: {
    submitter: "01a26cee-36ef-72fd-834e-4d0c69b293e4",
    policyVersionId: "01a26cee-76d7-702c-98a1-d4af5b208606",
  },
  energy: {
    live: {
      money: {
        microUsd: 1029,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    total: {
      money: {
        microUsd: 1029,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    unpricedCalls: {
      value: 0,
      label: "counted",
    },
  },
};

export const decidedTraceJson = {
  _tag: "trace",
  jobId: "01a26cee-7701-7790-acf4-8e2624ab0cfc",
  entries: [
    {
      eventId: "01a26cee-7703-70a3-8ab0-000dd54a35d7",
      at: "2026-12-13T01:04:57.091Z",
      workingDay: 0,
      event: "JobReceived",
    },
    {
      eventId: "01a26cee-7a52-7555-ba72-cf3ef66082d6",
      at: "2026-12-13T01:04:57.938Z",
      workingDay: 0,
      event: "DuplicateChecked",
      step: "entry",
    },
    {
      eventId: "01a26cee-7a6b-7453-9b04-a09f8d69ae1b",
      at: "2026-12-13T01:04:57.963Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "intake",
      callId: "01a26cee-7a6b-7451-b519-3c2ff63c4710",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-scoring+*/*/amount@30",
      },
    },
    {
      eventId: "01a26cee-7a72-7717-99ab-d6f04e976b17",
      at: "2026-12-13T01:04:57.970Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "intake",
      callId: "01a26cee-7a6b-7451-b519-3c2ff63c4710",
      purpose: "live",
      inputTokens: {
        value: 12,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 14,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 3,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7a76-768c-aada-23c3c39e2882",
      at: "2026-12-13T01:04:57.974Z",
      workingDay: 0,
      event: "IntakeChecked",
      step: "intake",
      score: {
        value: 0.97,
        label: "counted",
      },
      threshold: {
        value: 0.8,
        label: "counted",
      },
      passed: true,
    },
    {
      eventId: "01a26cee-7abd-7621-bd30-34181ae34eb2",
      at: "2026-12-13T01:04:58.045Z",
      workingDay: 0,
      event: "RunStarted",
      step: "extract/student",
      runId: "01a26cee-7aba-7650-869d-c73838624df6",
      identity: "extractor",
      level: "student",
      purpose: "live",
      budgetLimit: {
        value: 50000,
        label: "counted",
      },
    },
    {
      eventId: "01a26cee-7ac6-77f5-841f-4696b487f4cc",
      at: "2026-12-13T01:04:58.054Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "extract/student",
      runId: "01a26cee-7aba-7650-869d-c73838624df6",
      callId: "01a26cee-7ac4-7355-b6c1-59b48f7c7312",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-student",
      },
    },
    {
      eventId: "01a26cee-7ad7-7454-8d93-e676c7344e78",
      at: "2026-12-13T01:04:58.071Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "extract/student",
      callId: "01a26cee-7ac4-7355-b6c1-59b48f7c7312",
      purpose: "live",
      inputTokens: {
        value: 67,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 45,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 73,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7adc-726b-9d60-7c5bd725a9c7",
      at: "2026-12-13T01:04:58.076Z",
      workingDay: 0,
      event: "RunEnded",
      step: "extract/student",
      runId: "01a26cee-7aba-7650-869d-c73838624df6",
      identity: "extractor",
      level: "student",
      purpose: "live",
    },
    {
      eventId: "01a26cee-7b13-7052-9cd5-71734cb1a79a",
      at: "2026-12-13T01:04:58.131Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "field-check/student",
      callId: "01a26cee-7b11-7238-a8f1-93a08107d0a4",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-scoring+*/*/amount@30",
      },
    },
    {
      eventId: "01a26cee-7b1d-7514-a4b2-713f22229c12",
      at: "2026-12-13T01:04:58.141Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "field-check/student",
      callId: "01a26cee-7b11-7238-a8f1-93a08107d0a4",
      purpose: "live",
      inputTokens: {
        value: 34,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 26,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 6,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7b24-769e-8e89-4d3a01c0b544",
      at: "2026-12-13T01:04:58.148Z",
      workingDay: 0,
      event: "FieldChecked",
      step: "field-check/student",
      runId: "01a26cee-7aba-7650-869d-c73838624df6",
      level: "student",
      scores: [
        {
          field: "amount",
          score: {
            value: 0.96,
            label: "counted",
          },
        },
        {
          field: "date",
          score: {
            value: 0.95,
            label: "counted",
          },
        },
      ],
      threshold: {
        value: 0.9,
        label: "counted",
      },
      passed: true,
    },
    {
      eventId: "01a26cee-7b53-732e-8f3d-1d6f9e137d55",
      at: "2026-12-13T01:04:58.195Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "kind",
      callId: "01a26cee-7b51-76d5-8396-93b855df0f10",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-scoring+*/*/amount@30",
      },
    },
    {
      eventId: "01a26cee-7b5c-76f8-9aa2-3eb71fe59c1c",
      at: "2026-12-13T01:04:58.204Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "kind",
      callId: "01a26cee-7b51-76d5-8396-93b855df0f10",
      purpose: "live",
      inputTokens: {
        value: 12,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 43,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 6,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7b66-7759-8bae-c0c9f283726d",
      at: "2026-12-13T01:04:58.214Z",
      workingDay: 0,
      event: "KindDerived",
      step: "kind",
    },
    {
      eventId: "01a26cee-7b92-771b-86c6-ed664edac2d2",
      at: "2026-12-13T01:04:58.258Z",
      workingDay: 0,
      event: "LevelChosen",
      step: "level",
      level: "teacher",
      triggers: ["unseen-merchant", "policy-newer"],
      earned: false,
      shadow: true,
      bundleVersionId: "01a26cee-352a-72c4-890e-1b5b8a9b0929",
    },
    {
      eventId: "01a26cee-7bd6-7432-8da4-544ed9a9f966",
      at: "2026-12-13T01:04:58.326Z",
      workingDay: 0,
      event: "RunStarted",
      step: "decide/teacher",
      runId: "01a26cee-7bd4-7051-aa36-59ec5e879222",
      identity: "decider",
      level: "teacher",
      purpose: "live",
      budgetLimit: {
        value: 50000,
        label: "counted",
      },
    },
    {
      eventId: "01a26cee-7bdd-751d-a9c9-5eefaf631a8f",
      at: "2026-12-13T01:04:58.333Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "decide/teacher",
      runId: "01a26cee-7bd4-7051-aa36-59ec5e879222",
      callId: "01a26cee-7bdb-72ff-8d25-69cc0cdd5508",
      purpose: "live",
      model: {
        provider: "scripted",
        modelId: "s33-teacher",
      },
    },
    {
      eventId: "01a26cee-7be7-7469-a461-5bd5295d9b7a",
      at: "2026-12-13T01:04:58.343Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "decide/teacher",
      callId: "01a26cee-7bdb-72ff-8d25-69cc0cdd5508",
      purpose: "live",
      inputTokens: {
        value: 347,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 47,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 1746,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7bed-74c2-b4c6-c21f779594e6",
      at: "2026-12-13T01:04:58.349Z",
      workingDay: 0,
      event: "RunEnded",
      step: "decide/teacher",
      runId: "01a26cee-7bd4-7051-aa36-59ec5e879222",
      identity: "decider",
      level: "teacher",
      purpose: "live",
    },
    {
      eventId: "01a26cee-7c09-7182-91f8-7b06a19aa543",
      at: "2026-12-13T01:04:58.377Z",
      workingDay: 0,
      event: "ReasonChecked",
      step: "reason-check/teacher",
      runId: "01a26cee-7bd4-7051-aa36-59ec5e879222",
      level: "teacher",
      passed: true,
      checks: [
        {
          check: "clause-exists",
          passed: true,
        },
        {
          check: "amount-matches",
          passed: true,
        },
      ],
    },
    {
      eventId: "01a26cee-7c24-713f-ad06-360a06a7f29a",
      at: "2026-12-13T01:04:58.404Z",
      workingDay: 0,
      event: "DecisionIssued",
      step: "exit",
      runId: "01a26cee-7bd4-7051-aa36-59ec5e879222",
      level: "teacher",
      outcome: "accept",
      reason: "Clause 4.2 (Business meals) covers this receipt; 359.02 TRY is reimbursable.",
    },
    {
      eventId: "01a26cee-7c53-7321-99b8-3a999ea7110a",
      at: "2026-12-13T01:04:58.451Z",
      workingDay: 0,
      event: "RunStarted",
      step: "shadow/decide",
      runId: "01a26cee-7c52-7504-b051-bdf0b006dc8a",
      identity: "decider",
      level: "student",
      purpose: "shadow",
      budgetLimit: {
        value: 50000,
        label: "counted",
      },
    },
    {
      eventId: "01a26cee-7c56-7629-aa7c-c67ef4024d41",
      at: "2026-12-13T01:04:58.454Z",
      workingDay: 0,
      event: "ModelCallStarted",
      step: "shadow/decide",
      runId: "01a26cee-7c52-7504-b051-bdf0b006dc8a",
      callId: "01a26cee-7c56-7628-846f-9e4e2ff51eaa",
      purpose: "shadow",
      model: {
        provider: "scripted",
        modelId: "s33-student",
      },
    },
    {
      eventId: "01a26cee-7c5d-71bb-bf15-afc256b2d03e",
      at: "2026-12-13T01:04:58.461Z",
      workingDay: 0,
      event: "ModelCallMetered",
      step: "shadow/decide",
      callId: "01a26cee-7c56-7628-846f-9e4e2ff51eaa",
      purpose: "shadow",
      inputTokens: {
        value: 347,
        label: "estimated",
        source: "scripted",
      },
      outputTokens: {
        value: 47,
        label: "estimated",
        source: "scripted",
      },
      cost: {
        microUsd: 146,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    {
      eventId: "01a26cee-7c60-7043-b34d-135c095246c5",
      at: "2026-12-13T01:04:58.464Z",
      workingDay: 0,
      event: "RunEnded",
      step: "shadow/decide",
      runId: "01a26cee-7c52-7504-b051-bdf0b006dc8a",
      identity: "decider",
      level: "student",
      purpose: "shadow",
    },
  ],
  summary: {
    submitter: "01a26cee-3746-75bb-a710-9b79af1b08f3",
    policyVersionId: "01a26cee-76d7-702c-98a1-d4af5b208606",
    kind: "up-to-1000/4.2/meal",
    bundleVersionId: "01a26cee-352a-72c4-890e-1b5b8a9b0929",
  },
  energy: {
    live: {
      money: {
        microUsd: 1834,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    shadow: {
      money: {
        microUsd: 146,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    total: {
      money: {
        microUsd: 1980,
        label: "converted",
        priceListVersionId: "01a26cee-3527-7245-86dd-881854e6ade6",
      },
    },
    unpricedCalls: {
      value: 0,
      label: "counted",
    },
  },
};

/** The two jobs' rows of the `jobs` export, oldest first, as the export sends them. */
export const jobsJson = {
  _tag: "jobs",
  rows: [
    {
      jobId: "01a26cee-76f6-7155-8ce3-4ab4aa3201d1",
      at: "2026-12-13T01:04:57.080Z",
      workingDay: 0,
      imageIds: ["8547b8167efbd08501001745c05c96a43eefc46954f7dc4b15de6c405014d411"],
      status: "handed-off",
      handOff: {
        _tag: "HandOff",
        jobId: "01a26cee-76f6-7155-8ce3-4ab4aa3201d1",
      },
    },
    {
      jobId: "01a26cee-7701-7790-acf4-8e2624ab0cfc",
      at: "2026-12-13T01:04:57.091Z",
      workingDay: 0,
      imageIds: ["90fcc41dad6bd82c1571310c3acf9396012ee374bcb5b1e81b6bb46f0cfb26ea"],
      status: "decided",
      decision: {
        _tag: "Decision",
        jobId: "01a26cee-7701-7790-acf4-8e2624ab0cfc",
        outcome: "accept",
        reason: "Clause 4.2 (Business meals) covers this receipt; 359.02 TRY is reimbursable.",
        provisional: true,
      },
    },
  ],
};

export const passUpTrace = Schema.decodeUnknownSync(TraceExport)(passUpTraceJson);
export const decidedTrace = Schema.decodeUnknownSync(TraceExport)(decidedTraceJson);
export const jobsExport = Schema.decodeUnknownSync(JobsExport)(jobsJson);

/** Every money in `value` with `basis`, as a list-price-equivalent price list prices it (story 101). */
const withBasis = (value: unknown, basis: string): unknown =>
  Array.isArray(value)
    ? value.map((item) => withBasis(item, basis))
    : typeof value === "object" && value !== null
      ? Object.fromEntries([
          ...Object.entries(value).map(([key, item]) => [key, withBasis(item, basis)] as const),
          ...("microUsd" in value && "priceListVersionId" in value ? [["basis", basis] as const] : []),
        ])
      : value;

/**
 * Story 101 (REQ-594): the decided trace with the teacher on an OpenCode-Go-style subscription: every call's cost and
 * every energy sum priced from a list-price-equivalent entry, still `converted`.
 */
export const subscriptionTrace = Schema.decodeUnknownSync(TraceExport)(
  withBasis(decidedTraceJson, "list-price equivalent"),
);
