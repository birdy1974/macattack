/**
 * ============================================================================
 * Parallel stream capacity — "how many streams can this MAC/portal hold open?"
 * ============================================================================
 *
 * OwnTV's multiview feature (`MAX_MULTIVIEW_TILES = 4`) and core connection
 * policy (`ConnectionBudget`, `OpenStreamRegistry`, `AdaptivePortalLimiter`)
 * inspired three rules that this probe translates to MacAttack's TypeScript
 * measurement pipeline:
 *
 *   1. Four simultaneous streams is the ceiling of the multiview test (never
 *      silently reduced behind the operator's back), and each added stream is
 *      checked individually before the next one is opened.
 *   2. A portal-declared connection limit is honoured as the budget for the
 *      probe. An unknown / 0 limit does not block the test: the provider's own
 *      HTTP answer is the backstop.
 *   3. Opens are paced one at a time, never as a burst. A throttling or
 *      connection-limit refusal (HTTP 458 / 429, "max connections", ...)
 *      immediately ends the ramp and sets a run ceiling that is never raised
 *      again — the same AIMD/anti-burst lesson that keeps a `max_connections=1`
 *      account from being locked out.
 *
 * A "sustained" stream delivered real media bytes in a *concurrent* sample
 * window and, where the bitrate could be derived, stayed within 15 % of the
 * bitrate a player needs. Every ramp step re-probes all currently open streams
 * together, so aggregate contention (portal cap, upstream bandwidth, CDN
 * throttling) is measured rather than assumed from sequential probes.
 * ============================================================================
 */

import { pMapLimit, sleep } from "@/lib/parallel";
import { redactStreamUrl } from "@/lib/stalker-streams";
import { probeStream, type ProbeStatus, type StreamProbeResult } from "@/lib/stream-probe";

/** OwnTV `MAX_MULTIVIEW_TILES` — the largest simultaneous tile count we test. */
export const MAX_PARALLEL_STREAMS = 4;
export const DEFAULT_PARALLEL_PACE_MS = 600;
export const DEFAULT_PARALLEL_SAMPLE_MS = 3000;
/** A stream within 15 % of its required bitrate still plays without stalling. */
export const PARALLEL_SUSTAIN_RATIO = 0.85;
/** Cooldown after a throttle/limit refusal before any further probe call. */
const THROTTLE_COOLDOWN_MS = 1500;

export interface ParallelStreamCandidate {
  /** Human-readable channel/stream label for the evidence table. */
  name: string;
  /** Resolve a fresh playable URL for this candidate (create_link for Stalker). */
  resolve: () => Promise<{ url: string | null; error: string | null; httpStatus?: number | null }>;
}

export interface ParallelStreamAttempt {
  /** 1-based tile number in the concurrent set. */
  tile: number;
  channelName: string;
  /** Token-redacted stream URL (null when link resolution failed). */
  url: string | null;
  linkError: string | null;
  status: ProbeStatus | "link_failed";
  httpStatus: number | null;
  sustainedMbps: number | null;
  requiredMbps: number | null;
  bytesRead: number;
  sustained: boolean;
  error: string | null;
  warnings: string[];
}

export interface ParallelStreamStep {
  /** Number of streams opened together in this ramp step. */
  opened: number;
  /** Number of those streams that sustained real media at the required rate. */
  sustained: number;
  throttleDetected: boolean;
  refusal: string | null;
  streams: ParallelStreamAttempt[];
}

export type ParallelStopReason =
  | "complete"
  | "declared_limit"
  | "portal_refusal"
  | "degradation"
  | "throttle"
  | "no_channels"
  | "aborted"
  | "error";

export interface ParallelStreamCapacity {
  /** False only when the test could not be run at all (no channels / aborted). */
  measured: boolean;
  /**
   * Highest tile count at which *every* open stream sustained the sample —
   * i.e. how many streams this MAC/portal provably holds open at once.
   */
  maxSustained: number | null;
  /** Ceiling requested for this run (min(4, declared when known)). */
  target: number;
  /** Portal-declared max connections; null when unknown or 0. */
  declaredMax: number | null;
  /** How many streams were open in the final ramp step. */
  opened: number;
  stoppedBy: ParallelStopReason;
  /** Tile count at which the first stream failed to sustain (null if none). */
  degradedAt: number | null;
  /** HTTP 458 / 429 / connection-limit refusal observed during the ramp. */
  throttled: boolean;
  paceMs: number;
  sampleMs: number;
  attempts: ParallelStreamStep[];
  notes: string[];
  /** One-line summary suitable for a result cell or log line. */
  summary: string;
}

export interface ParallelCapacityOptions {
  candidates: ParallelStreamCandidate[];
  /** Declared max connections from account_info / Xtream user info. */
  declaredMax?: number | string | null;
  /** Maximum simultaneous streams to test (default 4, clamped 1–4). */
  maxStreams?: number;
  /** Delay between create_link/open steps to avoid bursting the portal. */
  paceMs?: number;
  /** Concurrent media sample duration per ramp step (default 3000 ms, min 2000). */
  sampleMs?: number;
  /** Extra headers (e.g. the MAG X-User-Agent header). */
  headers?: Record<string, string>;
  proxy?: import("@/lib/proxy").ProxyConfig | null;
  timeoutMs?: number;
  maxBytesPerProbe?: number;
  signal?: AbortSignal;
}

// ============================================================================
// PURE POLICY HELPERS (unit-tested without a network)
// ============================================================================

/** Parse a portal-declared connection limit; unknown / 0 / negative → null. */
export function declaredConnectionLimit(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === "number" ? String(value) : value.trim();
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * How many simultaneous streams to attempt. A declared limit is honoured as
 * the budget (so a max_connections=1 panel is never burst); an unknown or 0
 * limit allows the full multiview ceiling and lets the provider answer.
 */
export function parallelTargetLimit(
  declaredMax: number | string | null | undefined,
  maxStreams = MAX_PARALLEL_STREAMS
): number {
  const ceiling = Math.min(MAX_PARALLEL_STREAMS, Math.max(1, Math.floor(maxStreams) || 1));
  const declared = declaredConnectionLimit(declaredMax);
  return declared === null ? ceiling : Math.min(ceiling, declared);
}

/** True when the portal explicitly refused a connection because of its limit. */
export function isConnectionLimitRefusal(error: string | null | undefined): boolean {
  if (!error) return false;
  return (
    /\b(458|429)\b/.test(error) ||
    /max[\s_-]*connections|connections?[\s_-]*limit|too many (connections|streams|clients)|limit (reached|exceeded)|active connections|no free connections|cannot open more/i.test(
      error
    )
  );
}

/** True for throttling / transient refusal signals (AIMD backoff trigger). */
export function isThrottleSignal(error: string | null | undefined): boolean {
  if (!error) return false;
  return (
    isConnectionLimitRefusal(error) ||
    /\b(408|425|500|502|503|504)\b|timeout|timed out|econnreset|etimedout|socket hang up|network_error/i.test(
      error
    )
  );
}

/** Did this probe deliver real media at the bitrate a player requires? */
export function streamSustained(
  probe: StreamProbeResult,
  minRatio = PARALLEL_SUSTAIN_RATIO
): boolean {
  if (probe.status !== "measured" || probe.bytesRead <= 0) return false;
  if (probe.requiredMbps !== null && probe.sustainedMbps !== null && probe.requiredMbps > 0) {
    return probe.sustainedMbps >= probe.requiredMbps * minRatio;
  }
  if (probe.sustainedMbps !== null) return probe.sustainedMbps > 0;
  return probe.bytesRead >= 16 * 1024;
}

export function formatParallelStreams(capacity: ParallelStreamCapacity | null | undefined): string {
  if (!capacity || !capacity.measured || capacity.maxSustained === null) return "not measured";
  const declared = capacity.declaredMax !== null ? ` · declared max ${capacity.declaredMax}` : "";
  const note =
    capacity.stoppedBy === "portal_refusal"
      ? " · portal refused further streams"
      : capacity.stoppedBy === "degradation"
        ? ` · degraded at ${capacity.degradedAt}`
        : capacity.stoppedBy === "throttle"
          ? " · throttled"
          : "";
  return `${capacity.maxSustained}/${capacity.target} parallel stream(s) sustained${declared}${note}`;
}

// ============================================================================
// RAMP ENGINE
// ============================================================================

/**
 * Open 1..target simultaneous streams for one account, probing *all* open
 * streams concurrently at each step. Stops as soon as a stream degrades, the
 * portal refuses/throttles, or the target ceiling is reached.
 *
 * A single broken channel is not proof of an account cap: one non-throttle
 * link failure is skipped for the next candidate, and one degraded tile is
 * swapped once for a spare candidate and re-measured at the same tile count.
 */
export async function measureParallelCapacity(
  options: ParallelCapacityOptions
): Promise<ParallelStreamCapacity> {
  const declaredMax = declaredConnectionLimit(options.declaredMax);
  const target = parallelTargetLimit(declaredMax, options.maxStreams ?? MAX_PARALLEL_STREAMS);
  const paceMs = Math.max(0, Math.min(Math.floor(options.paceMs ?? DEFAULT_PARALLEL_PACE_MS), 5000));
  // probeStream clamps sampleMs to 2000–60000; mirror the floor so the
  // reported window is the window that actually ran.
  const sampleMs = Math.max(2000, Math.min(Math.floor(options.sampleMs ?? DEFAULT_PARALLEL_SAMPLE_MS), 15000));
  // Spare candidates beyond the tile ceiling: lets one broken channel link be
  // skipped and one degraded tile be replaced without exceeding the target.
  const pool = options.candidates.slice(0, target + 2);

  const capacity: ParallelStreamCapacity = {
    measured: false,
    maxSustained: null,
    target,
    declaredMax,
    opened: 0,
    stoppedBy: "no_channels",
    degradedAt: null,
    throttled: false,
    paceMs,
    sampleMs,
    attempts: [],
    notes: [],
    summary: "not measured",
  };
  const finish = () => {
    capacity.summary = formatParallelStreams(capacity);
    return capacity;
  };

  if (pool.length === 0) {
    capacity.notes.push("No distinct channels were available for the parallel stream test");
    return finish();
  }
  if (options.signal?.aborted) {
    capacity.stoppedBy = "aborted";
    capacity.notes.push("Parallel stream test aborted");
    return finish();
  }

  capacity.notes.push(
    declaredMax !== null
      ? `Portal declared max_connections=${declaredMax}; testing up to ${target} simultaneous stream(s) without exceeding that budget`
      : `Portal did not declare a connection limit (unknown/0); testing up to ${target} simultaneous stream(s), paced ${paceMs} ms apart`
  );

  const open: Array<{ channelName: string; url: string }> = [];
  let poolIndex = 0;
  let resolvesDone = 0;
  let replacementsUsed = 0;
  let highestFull = 0; // highest tile count where every open stream sustained
  let stopped = false;

  const pace = async () => {
    if (resolvesDone > 0 && paceMs > 0) await sleep(paceMs);
  };

  const resolveCandidate = async (
    candidate: ParallelStreamCandidate
  ): Promise<{ url: string | null; error: string | null; httpStatus: number | null }> => {
    try {
      const resolved = await candidate.resolve();
      return { url: resolved.url, error: resolved.error, httpStatus: resolved.httpStatus ?? null };
    } catch (error) {
      return { url: null, error: error instanceof Error ? error.message : "Stream link failed", httpStatus: null };
    }
  };

  const isRefusal = (resolved: { error: string | null; httpStatus: number | null }) =>
    resolved.httpStatus === 458 ||
    resolved.httpStatus === 429 ||
    isConnectionLimitRefusal(resolved.error);
  const isThrottle = (resolved: { error: string | null; httpStatus: number | null }) =>
    isRefusal(resolved) || isThrottleSignal(resolved.error);

  /** Record a link-resolution refusal/throttle and stop the ramp. */
  const stopOnLinkSignal = async (
    resolved: { error: string | null; httpStatus: number | null },
    candidateName: string
  ) => {
    const refusal = resolved.error || (resolved.httpStatus ? `HTTP ${resolved.httpStatus}` : null);
    capacity.throttled = true;
    capacity.attempts.push({
      opened: open.length + 1,
      sustained: open.length,
      throttleDetected: true,
      refusal,
      streams: [],
    });
    capacity.opened = open.length;
    capacity.measured = true;
    capacity.maxSustained = highestFull;
    capacity.stoppedBy = isRefusal(resolved) ? "portal_refusal" : "throttle";
    capacity.notes.push(
      isRefusal(resolved)
        ? `Portal refused a further stream at tile ${open.length + 1} ("${candidateName}"): ${refusal ?? "connection limit"}`
        : `Throttled while opening tile ${open.length + 1} ("${candidateName}"): ${refusal ?? "transient failure"}`
    );
    await sleep(THROTTLE_COOLDOWN_MS);
    stopped = true;
  };

  /** Probe every currently open stream at the same time: real contention. */
  const probeOpen = async (): Promise<ParallelStreamStep> => {
    const probes = await pMapLimit(
      open,
      open.length,
      async (entry) =>
        probeStream(entry.url, {
          sampleMs,
          timeoutMs: Math.max(options.timeoutMs ?? 8000, 5000),
          maxBytes: options.maxBytesPerProbe ?? 12 * 1024 * 1024,
          headers: options.headers,
          proxy: options.proxy ?? null,
          maxRetries: 0, // never amplify load during a concurrency probe
          signal: options.signal,
        }),
      { shouldStop: () => !!options.signal?.aborted }
    );

    const streams: ParallelStreamAttempt[] = open.map((entry, index) => {
      const probe = probes[index] ?? null;
      return {
        tile: index + 1,
        channelName: entry.channelName,
        url: redactStreamUrl(entry.url),
        linkError: null,
        status: probe?.status ?? "network_error",
        httpStatus: probe?.httpStatus ?? null,
        sustainedMbps: probe?.sustainedMbps ?? null,
        requiredMbps: probe?.requiredMbps ?? null,
        bytesRead: probe?.bytesRead ?? 0,
        sustained: probe ? streamSustained(probe) : false,
        error: probe?.errors[0] ?? null,
        warnings: probe?.warnings.slice(0, 3) ?? [],
      };
    });
    const sustained = streams.filter((entry) => entry.sustained).length;
    const failed = streams.filter((entry) => !entry.sustained);
    const refusal =
      failed.map((entry) => entry.error).find((error) => isConnectionLimitRefusal(error)) ??
      (failed.some((entry) => entry.httpStatus === 458 || entry.httpStatus === 429)
        ? `HTTP ${failed.find((entry) => entry.httpStatus === 458 || entry.httpStatus === 429)?.httpStatus}`
        : null);
    return {
      opened: open.length,
      sustained,
      throttleDetected: refusedOrThrottled(streams),
      refusal,
      streams,
    };
  };

  while (open.length < target && !stopped) {
    if (options.signal?.aborted) {
      capacity.stoppedBy = "aborted";
      capacity.notes.push("Parallel stream test aborted");
      break;
    }
    if (poolIndex >= pool.length) {
      // Ran out of distinct channels before reaching the ceiling.
      capacity.stoppedBy = open.length > 0 ? "no_channels" : "error";
      capacity.notes.push(
        open.length > 0
          ? `Only ${open.length} distinct channel(s) were available — below the ${target}-stream test ceiling`
          : "No channel link could be resolved for the parallel stream test"
      );
      break;
    }

    await pace();
    if (options.signal?.aborted) {
      capacity.stoppedBy = "aborted";
      capacity.notes.push("Parallel stream test aborted");
      break;
    }

    const candidate = pool[poolIndex];
    poolIndex += 1;
    resolvesDone += 1;
    const resolved = await resolveCandidate(candidate);

    if (!resolved.url || isRefusal(resolved)) {
      if (isThrottle(resolved)) {
        await stopOnLinkSignal(resolved, candidate.name);
        break;
      }
      // One broken channel must not be mistaken for an account cap: skip it
      // and try the next distinct candidate.
      capacity.attempts.push({
        opened: open.length + 1,
        sustained: open.length,
        throttleDetected: false,
        refusal: resolved.error,
        streams: [],
      });
      capacity.notes.push(
        `Skipped "${candidate.name}" (link failed at tile ${open.length + 1}): ${resolved.error || "no playable URL"}`
      );
      continue;
    }

    open.push({ channelName: candidate.name, url: resolved.url });
    capacity.opened = open.length;

    // Probe the whole open set together; on a non-throttle degradation, swap
    // the failed tile for a spare candidate once and re-measure this count.
    let reprobed = false;
    while (!stopped) {
      const step = await probeOpen();
      capacity.attempts.push(step);
      capacity.measured = true;
      if (step.sustained === step.opened) {
        highestFull = Math.max(highestFull, step.opened);
      }
      capacity.maxSustained = highestFull;

      if (options.signal?.aborted) {
        capacity.stoppedBy = "aborted";
        capacity.notes.push("Parallel stream test aborted");
        stopped = true;
        break;
      }
      if (step.refusal || (step.throttleDetected && step.streams.some((entry) => entry.httpStatus === 458 || entry.httpStatus === 429))) {
        capacity.throttled = true;
        capacity.stoppedBy = "portal_refusal";
        capacity.notes.push(
          `Portal refused or throttled concurrency at ${step.opened} stream(s)${step.refusal ? `: ${step.refusal}` : ""}`
        );
        await sleep(THROTTLE_COOLDOWN_MS);
        stopped = true;
        break;
      }
      if (step.throttleDetected) {
        capacity.throttled = true;
        capacity.stoppedBy = "throttle";
        capacity.notes.push(`Concurrency ramp stopped at ${step.opened} stream(s) after a transient throttle`);
        await sleep(THROTTLE_COOLDOWN_MS);
        stopped = true;
        break;
      }
      if (step.sustained < step.opened) {
        capacity.degradedAt = step.opened;
        const failedTile = step.streams.find((entry) => !entry.sustained);
        if (!reprobed && replacementsUsed < 1 && failedTile && poolIndex < pool.length) {
          replacementsUsed += 1;
          reprobed = true;
          const replacement = pool[poolIndex];
          poolIndex += 1;
          await pace();
          resolvesDone += 1;
          const retry = await resolveCandidate(replacement);
          if (!retry.url || isThrottle(retry)) {
            if (isThrottle(retry)) {
              capacity.throttled = true;
              capacity.stoppedBy = isRefusal(retry) ? "portal_refusal" : "throttle";
              capacity.notes.push(
                `Replacing the degraded stream was refused/throttled ("${replacement.name}"): ${retry.error || (retry.httpStatus ? `HTTP ${retry.httpStatus}` : "no playable URL")}`
              );
              await sleep(THROTTLE_COOLDOWN_MS);
            } else {
              capacity.stoppedBy = "degradation";
              capacity.notes.push(
                `${step.sustained}/${step.opened} simultaneous stream(s) sustained at tile ${step.opened}, and the spare channel "${replacement.name}" could not be linked`
              );
            }
            stopped = true;
            break;
          }
          open[failedTile.tile - 1] = { channelName: replacement.name, url: retry.url };
          capacity.notes.push(
            `Replaced the under-performing stream with "${replacement.name}" and re-measured ${open.length} tile(s)`
          );
          continue; // re-probe the same tile count with the spare channel
        }
        capacity.stoppedBy = "degradation";
        capacity.notes.push(
          `${step.sustained}/${step.opened} simultaneous stream(s) sustained the required bitrate at tile ${step.opened}`
        );
        stopped = true;
        break;
      }
      break; // every open stream sustained — open the next tile
    }
  }

  // Reached the full tested ceiling with every stream sustaining at the top.
  if (!stopped && open.length === target && highestFull === target) {
    capacity.stoppedBy =
      declaredMax !== null && declaredMax === target && target < MAX_PARALLEL_STREAMS
        ? "declared_limit"
        : "complete";
  }

  return finish();
}

function refusedOrThrottled(streams: ParallelStreamAttempt[]): boolean {
  return streams.some(
    (entry) =>
      isConnectionLimitRefusal(entry.error) ||
      entry.httpStatus === 458 ||
      entry.httpStatus === 429 ||
      (entry.status !== "measured" && isThrottleSignal(entry.error))
  );
}
