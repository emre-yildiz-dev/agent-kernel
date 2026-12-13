/**
 * The pack service (story 12, REQ-369, AD-23): the one way the kernel reads a domain pack. The interface is
 * `domain`'s; the worker and the server each provide this service from the same pack value. The kernel never imports
 * a pack's package.
 */
import type { DomainPack } from "@kernel/domain/pack";
import { Context, type Effect, Layer } from "effect";

/** The domain pack the process serves. A class key cannot be generic, so its shape is the bare `DomainPack`. */
export class Pack extends Context.Service<Pack, DomainPack>()("@kernel/kernel/Pack") {}

/** Provides the pack service from one pack value. */
export const packLayer = <P extends DomainPack>(pack: P): Layer.Layer<Pack> => Layer.succeed(Pack, pack);

/**
 * Reads the pack with its own type. A documented narrowing: a process serves one pack value (REQ-384), so the
 * caller names the type of the pack it provided with `packLayer`.
 */
export const packOf = <P extends DomainPack>(): Effect.Effect<P, never, Pack> => Pack.useSync((pack) => pack as P);
