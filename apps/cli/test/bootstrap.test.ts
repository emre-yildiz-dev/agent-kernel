/**
 * The bootstrap command's pure parts (story 73): arguments, model references split at the first `:`, the models and
 * their prices, the anchor rule (REQ-483), and the URL helpers on the socket form (REQ-434).
 */
import { describe, expect, it } from "@effect/vitest";
import {
  anchorDateOf,
  databaseNameOf,
  maintenanceUrlOf,
  modelReferenceOf,
  modelsOf,
  parseArguments,
} from "../src/commands/bootstrap.js";

describe("parseArguments", () => {
  it("reads --name value and --name=value", () => {
    expect(parseArguments(["--mode", "simulation", "--anchor-date=2026-11-26", "--student", "scripted:a"])).toEqual({
      mode: "simulation",
      "anchor-date": "2026-11-26",
      student: "scripted:a",
    });
    expect(parseArguments([])).toEqual({});
  });

  it("refuses an unknown flag, a repeated one, one with no value, and a bare word", () => {
    expect(parseArguments(["--nope", "x"])).toBeUndefined();
    expect(parseArguments(["--mode", "live", "--mode", "live"])).toBeUndefined();
    expect(parseArguments(["--mode"])).toBeUndefined();
    expect(parseArguments(["--mode="])).toBeUndefined();
    expect(parseArguments(["live"])).toBeUndefined();
  });
});

describe("modelReferenceOf", () => {
  it("splits at the first colon and decodes the provider", () => {
    expect(modelReferenceOf("bedrock:vendor.model-v1:0")).toEqual({
      provider: "bedrock",
      modelId: "vendor.model-v1:0",
    });
    expect(modelReferenceOf("opencode-go:some-model")).toEqual({ provider: "opencode-go", modelId: "some-model" });
  });

  it("refuses an unknown provider, no colon, and an empty model id", () => {
    expect(modelReferenceOf("openai:x")).toBeUndefined();
    expect(modelReferenceOf("scripted")).toBeUndefined();
    expect(modelReferenceOf("scripted:")).toBeUndefined();
  });
});

describe("modelsOf", () => {
  const entry = (reference: string, inputPrice = "0.25", outputPrice = "1.25", maxOutputTokens = 4_096) => ({
    reference,
    inputPrice,
    outputPrice,
    maxOutputTokens,
  });

  it("gives three references and integer micro-USD prices, one per reference", () => {
    const models = modelsOf([entry("scripted:s"), entry("scripted:t", "3", "15"), entry("scripted:s")]);
    expect(models?.references).toEqual({
      student: { provider: "scripted", modelId: "s" },
      teacher: { provider: "scripted", modelId: "t" },
      scoring: { provider: "scripted", modelId: "s" },
    });
    expect(models?.prices).toEqual([
      {
        provider: "scripted",
        modelId: "s",
        inputMicroUsdPerMillion: 250_000,
        outputMicroUsdPerMillion: 1_250_000,
        maxOutputTokens: 4_096,
        basis: "billed",
      },
      {
        provider: "scripted",
        modelId: "t",
        inputMicroUsdPerMillion: 3_000_000,
        outputMicroUsdPerMillion: 15_000_000,
        maxOutputTokens: 4_096,
        basis: "billed",
      },
    ]);
  });

  it("REQ-591: writes every entry's basis, billed by default, and refuses an unknown basis or two bases", () => {
    const lpe = { ...entry("opencode-go:t"), basis: "list-price equivalent" };
    const models = modelsOf([entry("scripted:s"), lpe, { ...entry("scripted:c"), basis: "billed" }]);
    expect(models?.prices.map((price) => [price.modelId, price.basis])).toEqual([
      ["s", "billed"],
      ["t", "list-price equivalent"],
      ["c", "billed"],
    ]);
    expect(modelsOf([entry("scripted:s"), { ...entry("scripted:t"), basis: "free" }, entry("scripted:c")])).toBe(
      undefined,
    );
    expect(modelsOf([lpe, entry("opencode-go:t"), entry("scripted:c")])).toBeUndefined();
  });

  it("refuses a malformed reference or price, and one reference with two prices", () => {
    expect(modelsOf([entry("nope"), entry("scripted:t"), entry("scripted:c")])).toBeUndefined();
    expect(modelsOf([entry("scripted:s", "-1"), entry("scripted:t"), entry("scripted:c")])).toBeUndefined();
    expect(modelsOf([entry("scripted:s"), entry("scripted:s", "9"), entry("scripted:c")])).toBeUndefined();
  });

  it("REQ-515: refuses a maximum output that is not a positive integer, and one reference with two maximums", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(modelsOf([entry("scripted:s", "0.25", "1.25", bad), entry("scripted:t"), entry("scripted:c")])).toBe(
        undefined,
      );
    }
    expect(
      modelsOf([entry("scripted:s"), entry("scripted:s", "0.25", "1.25", 8_192), entry("scripted:c")]),
    ).toBeUndefined();
  });
});

describe("anchorDateOf (REQ-483)", () => {
  const saturday = new Date("2026-11-28T12:00:00Z");
  const thursday = new Date("2026-11-26T12:00:00Z");

  it("live: the bootstrap's own working date, the next Monday on a weekend; a given date is refused", () => {
    expect(anchorDateOf("live", undefined, saturday)).toBe("2026-11-30");
    expect(anchorDateOf("live", undefined, thursday)).toBe("2026-11-26");
    expect(anchorDateOf("live", "2026-11-26", thursday)).toBeUndefined();
  });

  it("uses Istanbul time: 22:30 UTC on Friday is Saturday in Istanbul", () => {
    expect(anchorDateOf("live", undefined, new Date("2026-11-27T22:30:00Z"))).toBe("2026-11-30");
  });

  it("simulation: the given date, else the same rule; a non-date is refused", () => {
    expect(anchorDateOf("simulation", "2026-11-26", saturday)).toBe("2026-11-26");
    expect(anchorDateOf("simulation", undefined, saturday)).toBe("2026-11-30");
    expect(anchorDateOf("simulation", "2026-02-30", saturday)).toBeUndefined();
    expect(anchorDateOf("simulation", "26.11.2026", saturday)).toBeUndefined();
  });
});

describe("URL helpers (REQ-434)", () => {
  it("name the database of the socket form and keep host and user for the maintenance URL", () => {
    const socket = "postgresql:///kernel_sim?host=/run/postgresql&user=kernel_sim";
    expect(databaseNameOf(socket)).toBe("kernel_sim");
    const maintenance = new URL(maintenanceUrlOf(socket));
    expect(maintenance.pathname).toBe("/postgres");
    expect(maintenance.searchParams.get("host")).toBe("/run/postgresql");
    expect(maintenance.searchParams.get("user")).toBe("kernel_sim");
  });

  it("work on the TCP form", () => {
    const tcp = "postgres://kernel:kernel@localhost:25432/s73_abc?statement_timeout=5";
    expect(databaseNameOf(tcp)).toBe("s73_abc");
    expect(maintenanceUrlOf(tcp)).toBe("postgres://kernel:kernel@localhost:25432/postgres?statement_timeout=5");
  });

  it("refuse an unsafe or missing name", () => {
    expect(databaseNameOf("postgres://h/Kernel")).toBeUndefined();
    expect(databaseNameOf("postgres://h/a%22b")).toBeUndefined();
    expect(databaseNameOf("postgres://h/")).toBeUndefined();
    expect(databaseNameOf("not a url")).toBeUndefined();
  });
});
