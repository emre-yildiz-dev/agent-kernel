import * as os from "node:os";
import type { OtelConfigShape } from "@kernel/config/OtelConfig";

export interface BuiltResource {
  readonly serviceName: string;
  readonly attributes: Record<string, string | number>;
}

/**
 * The resource attributes on every exported span, log record and metric.
 *
 * `service.name` is the primary filter in Grafana. `service.instance.id` tells processes apart (hostname and
 * pid). `deployment.environment` names the environment.
 */
export const buildResource = (config: OtelConfigShape): BuiltResource => ({
  serviceName: config.serviceName,
  attributes: {
    "service.name": config.serviceName,
    "service.version": config.serviceVersion,
    "service.instance.id": `${os.hostname()}:${process.pid}`,
    "deployment.environment": config.deploymentEnvironment,
    "process.pid": process.pid,
    "process.runtime.name": "bun",
    "process.runtime.version": (globalThis as { Bun?: { version: string } }).Bun?.version ?? process.version,
  },
});
