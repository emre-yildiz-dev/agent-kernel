import * as Agents from "@kernel/agents";
import * as Auth from "@kernel/auth";
import * as Cli from "@kernel/cli";
import * as Config from "@kernel/config";
import { DbConfig } from "@kernel/config/DbConfig";
import * as Db from "@kernel/db";
import * as Domain from "@kernel/domain";
import * as Durable from "@kernel/durable";
import * as Kernel from "@kernel/kernel";
import * as Observability from "@kernel/observability";
import * as Receipts from "@kernel/receipts";
import { receiptPack } from "@kernel/receipts/pack";
import * as Server from "@kernel/server";
import * as Sim from "@kernel/sim";
import * as TestUtils from "@kernel/test-utils";
import * as Web from "@kernel/web";
import * as Worker from "@kernel/worker";
import { describe, expect, it } from "vitest";

// Lives in scripts/ so that no package or app imports apps/*.
describe("workspace aliases", () => {
  // REQ-002: every package and app of the approved structure resolves as @kernel/<name>.
  it.each([
    ["@kernel/domain", Domain],
    ["@kernel/config", Config],
    ["@kernel/db", Db],
    ["@kernel/durable", Durable],
    ["@kernel/observability", Observability],
    ["@kernel/auth", Auth],
    ["@kernel/agents", Agents],
    ["@kernel/receipts", Receipts],
    ["@kernel/kernel", Kernel],
    ["@kernel/sim", Sim],
    ["@kernel/test-utils", TestUtils],
    ["@kernel/server", Server],
    ["@kernel/worker", Worker],
    ["@kernel/web", Web],
    ["@kernel/cli", Cli],
  ])("%s resolves", (_alias, module) => {
    expect(module).toBeTypeOf("object");
  });

  // REQ-255: a module file under a package's src resolves by subpath, with no entry point naming it.
  it("@kernel/config/DbConfig resolves by subpath", () => {
    expect(DbConfig.key).toBe("config/DbConfig");
  });

  // REQ-372: the receipt pack resolves by subpath.
  it("@kernel/receipts/pack resolves by subpath", () => {
    expect(receiptPack.name).toBe("receipts");
  });
});
