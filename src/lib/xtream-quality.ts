/**
 * Xtream Codes account quality check.
 *
 * Mirrors the Stalker path (src/lib/mac-quality.ts) but authenticates with
 * username/password: login → live categories → live streams → direct stream
 * URLs → the same media probe, optional ffmpeg picture pass, thumbnails and
 * aggregation. The result reuses the MAC report shape so the UI and exports
 * treat both protocols identically.
 */

import { thumbnailGeneration } from "@/lib/thumbnail-store";
import { archiveChannelKey, verifyArchiveCandidates, type CatchUpVerification } from "@/lib/catchup-verification";
import { probeStream, scoreStreamProbe, type StreamScore } from "@/lib/stream-probe";
import type { PictureAnalysis } from "@/lib/ffmpeg-tools";
import { aggregateChannels, type MacQualityChannelResult, type MacStreamQualityReport } from "@/lib/mac-quality";
import { analyzePicture, detectFfmpeg } from "@/lib/ffmpeg-tools";
import {
  captureChannelThumbnail,
  summariseThumbnails,
  type ThumbnailOutcome,
} from "@/lib/thumbnail-report";
import { detectLabelMismatch } from "@/lib/label-mismatch";
import { pMapLimit } from "@/lib/parallel";
import { measureParallelCapacity, DEFAULT_PARALLEL_PACE_MS, DEFAULT_PARALLEL_SAMPLE_MS } from "@/lib/parallel-streams";
import {
  parseXtreamUrl,
  xtreamAccount,
  xtreamCategories,
  xtreamLiveStreams,
  xtreamStreamUrl,
  xtreamArchiveUrl,
  type XtreamCredentials,
  type XtreamStream,
  type XtreamCategory,
} from "@/lib/xtream-streams";

export interface XtreamQualityOptions {
  /** Either the full Xtream URL or explicit credentials. */
  url?: string;
  credentials?: XtreamCredentials;
  channelsToProbe?: number;
  sampleMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  pictureChecks?: boolean;
  thumbnails?: boolean;
  checkCatchUp?: boolean;
  concurrency?: number;
  /** Run the parallel-stream capacity ramp (default true). */
  parallelStreams?: boolean;
  /** Pacing between stream opens (default 600 ms). */
  parallelPaceMs?: number;
  /** Media sample window per concurrent ramp step (default 3000 ms). */
  parallelSampleMs?: number;
}

export interface XtreamAccountSummary {
  username: string;
  status: string | null;
  expiryDate: string | null;
  maxConnections: string | null;
  activeConnections: string | null;
  categories: number;
  liveStreams: number;
}

const DEFAULT_CHANNELS = 3;
const DEFAULT_SAMPLE_MS = 8000;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Spread the sample across categories so one broken group cannot dominate. */
export function selectXtreamStreams(streams: XtreamStream[], count: number): XtreamStream[] {
  if (count <= 0) return [];
  const byCategory = new Map<string, XtreamStream[]>();
  for (const stream of streams) {
    const key = stream.categoryId ?? "unknown";
    const list = byCategory.get(key) ?? [];
    list.push(stream);
    byCategory.set(key, list);
  }
  const selected: XtreamStream[] = [];
  const used = new Set<string>();
  const add = (stream: XtreamStream) => {
    if (used.has(stream.id)) return;
    used.add(stream.id);
    selected.push(stream);
  };
  for (const list of byCategory.values()) {
    if (selected.length >= count) break;
    add(list[0]);
  }
  for (const stream of streams) {
    if (selected.length >= count) break;
    add(stream);
  }
  return selected.slice(0, count);
}

export async function checkXtreamAccountQuality(
  options: XtreamQualityOptions
): Promise<{ report: MacStreamQualityReport | null; account: XtreamAccountSummary | null; error: string | null }> {
  const startedAt = Date.now();
  const captureGeneration = thumbnailGeneration();
  const credentials = options.credentials ?? parseXtreamUrl(options.url || "");
  if (!credentials) {
    return { report: null, account: null, error: "Not an Xtream URL (expected player_api.php or get.php with username/password)" };
  }

  const channelsToProbe = clamp(options.channelsToProbe ?? DEFAULT_CHANNELS, 1, 8);
  const sampleMs = clamp(options.sampleMs ?? DEFAULT_SAMPLE_MS, 3000, 60000);
  const concurrency = clamp(options.concurrency ?? 2, 1, 4);

  const login = await xtreamAccount(credentials, { timeoutMs: options.timeoutMs, signal: options.signal });
  if (!login.auth || !login.account) {
    return { report: null, account: null, error: login.error || "Xtream login failed" };
  }

  const [categories, streams] = await Promise.all([
    xtreamCategories(credentials, "live", { timeoutMs: options.timeoutMs, signal: options.signal }),
    xtreamLiveStreams(credentials, { timeoutMs: options.timeoutMs, signal: options.signal, limit: 500, throwOnError: true }),
  ]);

  const categoryTitles = new Map(categories.map((category) => [category.id, category.name]));
  const selection = selectXtreamStreams(streams, channelsToProbe);
  const ffmpeg = await detectFfmpeg();

  const probed = await pMapLimit(
    selection,
    concurrency,
    async (stream) => {
      const url = xtreamStreamUrl(credentials, stream.id, "ts");
      const probe = await probeStream(url, {
        sampleMs,
        timeoutMs: Math.max(options.timeoutMs ?? 8000, 8000),
        signal: options.signal,
        headers: { "User-Agent": "VLC/3.0.20 LibVLC/3.0.20" },
      });
      const labelMismatch = detectLabelMismatch(stream.name, {
        height: probe.resolution?.height ?? null,
        videoBitrateMbps: probe.ts?.videoBitrateMbps ?? probe.requiredMbps ?? null,
      });
      return { stream, url, probe, labelMismatch, score: scoreStreamProbe(probe, { labelMismatch }) };
    },
    { shouldStop: () => !!options.signal?.aborted }
  );

  const channels: MacQualityChannelResult[] = [];
  const liveUrls: string[] = [];

  for (const entry of probed) {
    if (!entry) continue;
    const { stream, url, probe, labelMismatch, score } = entry;
    channels.push({
      name: stream.name,
      genreId: stream.categoryId,
      genreTitle: stream.categoryId ? categoryTitles.get(stream.categoryId) ?? null : null,
      url: `${credentials.base}/live/${credentials.username}/***/${stream.id}.ts`,
      linkError: null,
      probe,
      score,
      labelMismatch,
      picture: null,
      thumbnail: null,
    });
    liveUrls.push(url);
  }

  // Optional picture pass + thumbnails (sequential: keep load predictable).
  const thumbnailsEnabled = options.thumbnails ?? true;
  const captureThumbnails = thumbnailsEnabled && ffmpeg.available;
  const pictureChecksEnabled = options.pictureChecks ?? true;
  const thumbnails: ThumbnailOutcome[] = [];

  if (ffmpeg.available && (pictureChecksEnabled || captureThumbnails)) {
    for (let index = 0; index < channels.length; index += 1) {
      if (options.signal?.aborted) break;
      const liveUrl = liveUrls[index];
      if (!liveUrl) continue;
      if (pictureChecksEnabled) {
        const picture: PictureAnalysis = await analyzePicture(liveUrl, {
          seconds: Math.max(5, Math.min(Math.round(sampleMs / 1000), 12)),
          timeoutMs: (Math.max(5, Math.round(sampleMs / 1000)) + 20) * 1000,
          userAgent: "VLC/3.0.20 LibVLC/3.0.20",
          signal: options.signal,
        });
        channels[index].picture = picture;
        if (picture.analyzed && channels[index].probe) {
          channels[index].score = scoreStreamProbe(channels[index].probe as never, {
            picture: {
              analyzed: true,
              frozenDetected: picture.frozenDetected,
              blackDetected: picture.blackDetected,
              frozenDurationSec: picture.frozenDurationSec,
              blackDurationSec: picture.blackDurationSec,
              fps: picture.fps,
              videoBitrateMbps: picture.videoBitrateMbps,
            },
            labelMismatch: channels[index].labelMismatch,
          });
        }
      }

      if (captureThumbnails) {
        const outcome = await captureChannelThumbnail({
          generation: captureGeneration,
          key: `xtream-${credentials.username}-${index}-${Date.now()}`,
          channel: channels[index].name,
          url: liveUrl,
          userAgent: "VLC/3.0.20 LibVLC/3.0.20",
          signal: options.signal,
        });
        thumbnails.push(outcome);
        channels[index].thumbnail = outcome.name;
      }
    }
  }

  const catchUp = await verifyXtreamCatchUp(credentials, streams, categories, login.serverInfo, options);

  // ── parallel stream capacity (OwnTV multiview-style simultaneous tiles) ───
  // Same paced 1→4 ramp as the Stalker path, using direct /live/ URLs. The
  // panel's declared max_connections is honoured as the budget; Xtream panels
  // answer excess opens with HTTP 458, which the ramp treats as a refusal.
  let parallel: import("@/lib/parallel-streams").ParallelStreamCapacity | null = null;
  if (options.parallelStreams !== false && streams.length > 0) {
    const seen = new Set<string>();
    const ordered = [...selection, ...streams].filter((stream) => {
      if (seen.has(stream.id)) return false;
      seen.add(stream.id);
      return true;
    });
    parallel = await measureParallelCapacity({
      candidates: ordered.slice(0, 8).map((stream) => ({
        name: stream.name,
        resolve: async () => ({ url: xtreamStreamUrl(credentials, stream.id, "ts"), error: null }),
      })),
      declaredMax: login.account.maxConnections,
      paceMs: options.parallelPaceMs ?? DEFAULT_PARALLEL_PACE_MS,
      sampleMs: options.parallelSampleMs ?? DEFAULT_PARALLEL_SAMPLE_MS,
      headers: { "User-Agent": "VLC/3.0.20 LibVLC/3.0.20" },
      timeoutMs: Math.max(options.timeoutMs ?? 8000, 8000),
      signal: options.signal,
    });
  }

  const aggregate = aggregateChannels(channels);
  aggregate.labelMismatches = channels.filter((channel) => channel.labelMismatch).length;

  const notes = [
    `Xtream account ${credentials.username}@${new URL(credentials.base).host}: ${streams.length} live stream(s) in ${categories.length} categories`,
  ];
  if (!ffmpeg.available) notes.push("Picture checks skipped: ffmpeg is not installed on this host");
  if (aggregate.frozenChannels > 0) notes.push(`${aggregate.frozenChannels} stream(s) look frozen`);
  if (aggregate.labelMismatches > 0) notes.push(`${aggregate.labelMismatches} stream(s) are mislabeled`);
  if ((catchUp.advertisedChannels ?? 0) > 0) {
    notes.push(`Catch-up: ${catchUp.channels?.filter((c) => c.status === "playable").length ?? 0}/${catchUp.advertisedChannels} advertised channels have playable archive media; see the saved channel/genre inventory`);
  }
  if (parallel) notes.push(`Parallel streams: ${parallel.summary}`);

  const report: MacStreamQualityReport = {
    version: 2,
    mac: credentials.username,
    measuredAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    portal: {
      serverPath: credentials.base,
      serialNumber: "—",
      userAgent: "VLC/3.0.20 LibVLC/3.0.20",
      userAgentAttempts: 1,
      channelListSource: "get_all_channels",
      channelsListed: streams.length,
      linksResolved: channels.length,
      linksFailed: 0,
      viaProxy: null,
    },
    tooling: { ffmpeg: { available: ffmpeg.available, version: ffmpeg.version, reason: ffmpeg.reason } },
    channels,
    genreGroups: [],
    catchUp,
    thumbnails: await summariseThumbnails(thumbnailsEnabled, captureThumbnails, thumbnails),
    parallelStreams: parallel,
    aggregate,
    notes,
    limitations: [
      "Measured from the scanner host's network, not the viewer's device, Wi-Fi or ISP route.",
      `Only ${channelsToProbe} stream(s) were sampled for a few seconds each — peak-hour congestion is not covered.`,
      "Catch-up checks sample up to 3 advertised channels across categories. Archive URL + media does not prove broadcast time/content or full retention. Panels without timezone metadata use UTC.",
      "Parallel stream capacity is a short, paced 1→4 simultaneous-play probe of distinct streams from the scanner host; a panel could still throttle longer sessions, another device or peak-hour viewing.",
    ],
  };

  return {
    report,
    account: {
      username: credentials.username,
      status: login.account.status,
      expiryDate: login.account.expiryDate,
      maxConnections: login.account.maxConnections,
      activeConnections: login.account.activeConnections,
      categories: categories.length,
      liveStreams: streams.length,
    },
    error: null,
  };
}

export type { StreamScore };

function verifyXtreamCatchUp(credentials: XtreamCredentials, streams: XtreamStream[],
  categories: XtreamCategory[], serverInfo: Record<string, unknown> | null,
  options: XtreamQualityOptions & { channelKeys?: string[]; skipCheckedKeys?: string[]; channelLimit?: number }
): Promise<CatchUpVerification> {
  return verifyArchiveCandidates({
    candidates: streams.filter((stream) => stream.tvArchive).map((stream) => ({
      ...stream, genreId: stream.categoryId, days: stream.tvArchiveDays,
      genreTitle: categories.find((c) => c.id === stream.categoryId)?.name ?? null,
    })),
    enabled: options.checkCatchUp !== false, channelKeys: options.channelKeys, skipCheckedKeys: options.skipCheckedKeys, channelLimit: options.channelLimit,
    methods: ["xtream-timeshift"],
    resolve: async (stream, minutesAgo) => {
      try {
        return { url: xtreamArchiveUrl(credentials, stream.id, minutesAgo,
          typeof serverInfo?.timezone === "string" ? serverInfo.timezone : "UTC"),
          linkResolved: true, error: null };
      } catch {
        return { url: null, linkResolved: false, error: "Panel reported an unsupported timezone" };
      }
    },
    sampleMs: options.sampleMs ?? 3000, signal: options.signal, userAgent: "VLC/3.0.20 LibVLC/3.0.20",
  });
}

/** Archive-only recheck for stored Xtream results. */
export async function checkXtreamCatchUp(options: XtreamQualityOptions & {
  channelKeys?: string[]; skipCheckedKeys?: string[]; channelLimit?: number;
}): Promise<CatchUpVerification> {
  const credentials = options.credentials ?? parseXtreamUrl(options.url || "");
  if (!credentials) throw new Error("Xtream credentials are missing");
  const login = await xtreamAccount(credentials, options);
  if (!login.auth || !login.account) throw new Error(login.error || "Xtream authentication failed");
  const [streams, categories] = await Promise.all([
    xtreamLiveStreams(credentials, { ...options, limit: 3000, throwOnError: true }), xtreamCategories(credentials, "live", options),
  ]);
  if (options.channelKeys?.some((key) => !streams.some((c) => c.tvArchive && archiveChannelKey({ ...c, genreId: c.categoryId, days: c.tvArchiveDays }) === key))) {
    throw new Error("Requested archive channel is no longer advertised in the fetched catalogue");
  }
  return verifyXtreamCatchUp(credentials, streams, categories, login.serverInfo, options);
}
