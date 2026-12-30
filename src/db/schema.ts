import type { CatchUpVerification } from "@/lib/catchup-verification";
import {
  pgTable,
  serial,
  text,
  timestamp,
  integer,
  jsonb,
  real,
} from "drizzle-orm/pg-core";

export const scanJobs = pgTable("scan_jobs", {
  id: serial("id").primaryKey(),
  portalUrl: text("portal_url").notNull(),
  /** Additional portals for a multi-portal run (portalUrl is the first). */
  portalUrls: jsonb("portal_urls").$type<string[]>(),
  /** "prefix" (enumerate a MAC prefix) or "list" (check a supplied MAC list). */
  scanMode: text("scan_mode").notNull().default("prefix"),
  /** MAC list for scanMode = "list". */
  macList: jsonb("mac_list").$type<string[]>(),
  /** Parallel MAC checks (capped in the scanner; portals rate-limit). */
  concurrency: integer("concurrency").notNull().default(1),
  macPrefix: text("mac_prefix").notNull().default("00:1A:79"),
  status: text("status").notNull().default("pending"), // pending, running, paused, completed, error
  timeoutMs: integer("timeout_ms").notNull().default(5000),
  outputFilename: text("output_filename").notNull().default("mac_results"),
  selectedFields: jsonb("selected_fields").$type<string[]>().notNull(),
  totalTested: integer("total_tested").notNull().default(0),
  totalFound: integer("total_found").notNull().default(0),
  currentMac: text("current_mac"),
  // Home Assistant integration
  haUrl: text("ha_url"),
  haToken: text("ha_token"),
  haEntityId: text("ha_entity_id"),
  blockSize: integer("block_size").notNull().default(8000),

  // ── Portal connectivity diagnostics (one short sample per job) ──
  // TCP connect timing to the portal host:port (not ICMP packet loss)
  pingMinMs: real("ping_min_ms"),
  pingAvgMs: real("ping_avg_ms"),
  pingMaxMs: real("ping_max_ms"),
  pingStdevMs: real("ping_stdev_ms"),
  // Legacy property/SQL name; this stores failed TCP connection attempts, not packet loss.
  pingLossPct: real("ping_loss_pct"),
  pingProbes: integer("ping_probes"),
  pingSuccessful: integer("ping_successful"),
  pingProbeMs: integer("ping_probe_ms"), // delay between probes in ms
  pingP50Ms: real("ping_p50_ms"),
  pingP95Ms: real("ping_p95_ms"),
  pingWindowMs: integer("ping_window_ms"), // actual wall-clock probe window
  pingRtts: jsonb("ping_rtts").$type<Array<number | null>>(), // per-probe connect times; null = failed
  diagnosticsAt: timestamp("diagnostics_at"),
  // Instrumented HTTP waterfall to the handshake endpoint (ms)
  httpDnsMs: real("http_dns_ms"),
  httpTcpMs: real("http_tcp_ms"),
  httpTlsMs: real("http_tls_ms"),
  httpTtfbMs: real("http_ttfb_ms"),
  httpTotalMs: real("http_total_ms"),
  httpStatusCode: integer("http_status_code"),
  httpError: text("http_error"), // non-fatal HTTP timing error
  pingError: text("ping_error"), // non-fatal TCP probe error message

  /** Xtream credentials when the job targets an Xtream panel instead of Stalker. */
  xtreamUsername: text("xtream_username"),
  xtreamPassword: text("xtream_password"),

  // Server geolocation (resolved once at start-up)
  serverIp: text("server_ip"),
  serverGeoRaw: jsonb("server_geo_raw"),

  // ── Stream quality check (runs for every MAC that passes the filters) ──
  qualityCheckEnabled: integer("quality_check_enabled").notNull().default(1),
  qualityChannels: integer("quality_channels").notNull().default(3),
  qualitySampleMs: integer("quality_sample_ms").notNull().default(30000),
  /** Comma-separated channel names to measure instead of the genre spread (fuzzy-matched). */
  qualityChannelWatchlist: text("quality_channel_watchlist").notNull().default(""),
  // Optional add-ons (all safe to leave off / unavailable)
  uaRotationEnabled: integer("ua_rotation_enabled").notNull().default(1),
  pictureChecksEnabled: integer("picture_checks_enabled").notNull().default(1),
  thumbnailsEnabled: integer("thumbnails_enabled").notNull().default(1),
  catchUpCheckEnabled: integer("catch_up_check_enabled").notNull().default(1),

  // ── Filters (applied at scan time; stored so history/UI can replay them) ──
  genreFilterEnabled: integer("genre_filter_enabled").notNull().default(0), // 0/1 boolean
  genreFilterKeywords: text("genre_filter_keywords").notNull().default(""),
  genreFilterMatchLive: integer("genre_filter_match_live").notNull().default(1),
  genreFilterMatchVod: integer("genre_filter_match_vod").notNull().default(1),
  genreFilterMatchSeries: integer("genre_filter_match_series").notNull().default(1),
  expireFilterEnabled: integer("expire_filter_enabled").notNull().default(0),
  expireFilterMinDate: text("expire_filter_min_date"), // YYYY-MM-DD, null = no filter
  expireFilterIncludeUnlimited: integer("expire_filter_include_unlimited").notNull().default(1),

  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const scanResults = pgTable("scan_results", {
  id: serial("id").primaryKey(),
  jobId: integer("job_id")
    .references(() => scanJobs.id, { onDelete: "cascade" })
    .notNull(),
  macAddress: text("mac_address").notNull(),
  portalUrl: text("portal_url").notNull(),
  expireDate: text("expire_date"),
  serverLocation: text("server_location"),
  tariffPlan: text("tariff_plan"),
  maxConnections: text("max_connections"),
  activeConnections: text("active_connections"),
  createdAt: timestamp("created_at"),
  accountStatus: text("account_status"),
  phoneNumber: text("phone_number"),
  // Network performance for this specific MAC's account_info call (ms)
  responseTimeMs: integer("response_time_ms"),
  handshakeTimeMs: integer("handshake_time_ms"),
  accountInfoTimeMs: integer("account_info_time_ms"),
  // New fields
  timezone: text("timezone"),
  // Device/account activity fields when a portal includes them in a requested
  // profile or account_info response (null when not exposed by that portal).
  portalOnline: text("portal_online"),
  lastActive: text("last_active"),
  username: text("username"),
  password: text("password"),
  playlistGenres: text("playlist_genres"),
  vodCategories: text("vod_categories"),
  // Number of category/genre entries the portal returned for this MAC
  // (null when the list could not be retrieved at all, 0 when the portal
  // answered but returned no entries). Exported as result fields.
  itvGenreCount: integer("itv_genre_count"),
  vodCategoryCount: integer("vod_category_count"),
  seriesCategoryCount: integer("series_category_count"),
  /** "stalker" or "xtream" — how this result was produced. */
  protocol: text("protocol").notNull().default("stalker"),

  // ── Measured stream quality for this MAC (see src/lib/mac-quality.ts) ──
  // Populated right after the MAC is validated and passes the user's filters.
  stalkerServerPath: text("stalker_server_path"),
  qualityVerdict: text("quality_verdict"), // excellent | good | fair | poor | unusable | unknown
  qualityScore: real("quality_score"), // 0-10 aggregate
  qualitySpeedScore: real("quality_speed_score"),
  qualityQualityScore: real("quality_quality_score"),
  qualityStabilityScore: real("quality_stability_score"),
  qualityResolution: text("quality_resolution"), // e.g. "1080p"
  qualityCodec: text("quality_codec"), // e.g. "H.264"
  qualityThroughputMbps: real("quality_throughput_mbps"),
  qualityRequiredMbps: real("quality_required_mbps"),
  qualityChannelsPlayable: integer("quality_channels_playable"),
  qualityChannelsProbed: integer("quality_channels_probed"),
  /** Median time from request to first media byte across probed channels (ms). */
  qualityFirstByteMs: real("quality_first_byte_ms"),
  qualityCheckedAt: timestamp("quality_checked_at"),
  qualityReport: jsonb("quality_report").$type<unknown>(),
  /** Extra evidence columns for the results table / CSV. */
  qualityFrozen: integer("quality_frozen"), // 1 = a sustained frozen picture was detected
  qualityLabelMismatch: text("quality_label_mismatch"), // e.g. "Label says 4K but the stream delivers 720p"
  qualityRetries: integer("quality_retries"),
  qualityThroughputCv: real("quality_throughput_cv"), // throughput variation over the sample
  qualityCatchUpStatus: text("quality_catch_up_status"), // verified | advertised_but_failed | not_advertised | not_checked
  /** Durable per-channel archive evidence and per-genre availability, not thumbnails. */
  qualityCatchUpSummary: jsonb("quality_catch_up_summary").$type<CatchUpVerification>(),
  qualityCatchUpDays: real("quality_catch_up_days"), // archive depth actually verified (days)
  qualityThumbnail: text("quality_thumbnail"), // file name served by /api/scan/thumbnail
  qualityEwma: real("quality_ewma"), // rolling score across probe runs
  qualityTrend: text("quality_trend"), // improving | stable | degrading | insufficient_data
  /** Per-genre summary of the measurement (genre aggregation, Wave 3). */
  qualityGenreSummary: jsonb("quality_genre_summary").$type<unknown>(),
  // Measured simultaneous-stream capacity (OwnTV multiview-style 1→4 ramp):
  // how many live streams this one MAC/portal actually sustained at once.
  qualityParallelStreams: integer("quality_parallel_streams"), // sustained count
  qualityParallelStreamsTested: integer("quality_parallel_streams_tested"), // ceiling attempted (≤4)
  qualityParallelProbe: jsonb("quality_parallel_probe").$type<unknown>(), // full ramp evidence

  rawData: jsonb("raw_data"),
  foundAt: timestamp("found_at").defaultNow().notNull(),
});

export const scanLogs = pgTable("scan_logs", {
  id: serial("id").primaryKey(),
  jobId: integer("job_id")
    .references(() => scanJobs.id, { onDelete: "cascade" })
    .notNull(),
  level: text("level").notNull().default("info"), // info, warning, error, success
  message: text("message").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ── Probe history: one row per quality check, for trend/EWMA and alerts ──
export const qualityProbeRuns = pgTable("quality_probe_runs", {
  id: serial("id").primaryKey(),
  resultId: integer("result_id")
    .references(() => scanResults.id, { onDelete: "cascade" })
    .notNull(),
  jobId: integer("job_id"),
  macAddress: text("mac_address").notNull(),
  measuredAt: timestamp("measured_at").defaultNow().notNull(),
  overallScore: real("overall_score"),
  speedScore: real("speed_score"),
  qualityScore: real("quality_score"),
  stabilityScore: real("stability_score"),
  verdict: text("verdict"),
  throughputMbps: real("throughput_mbps"),
  requiredMbps: real("required_mbps"),
  channelsPlayable: integer("channels_playable"),
  channelsProbed: integer("channels_probed"),
  frozen: integer("frozen").default(0),
  labelMismatches: integer("label_mismatches").default(0),
  viaProxy: text("via_proxy"),
  source: text("source").notNull().default("scan"), // scan | manual | monitor
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ── Stable subscription M3U URLs (revocable tokens) ──
export const playlistTokens = pgTable("playlist_tokens", {
  id: serial("id").primaryKey(),
  resultId: integer("result_id")
    .references(() => scanResults.id, { onDelete: "cascade" })
    .notNull(),
  token: text("token").notNull().unique(),
  /** Max channels to resolve per fetch (keeps load predictable). */
  limitCount: integer("limit_count").notNull().default(200),
  revoked: integer("revoked").notNull().default(0),
  fetchCount: integer("fetch_count").notNull().default(0),
  lastFetchedAt: timestamp("last_fetched_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ── Monitoring / alerts over stored results ──
export const monitors = pgTable("monitors", {
  id: serial("id").primaryKey(),
  resultId: integer("result_id")
    .references(() => scanResults.id, { onDelete: "cascade" })
    .notNull(),
  enabled: integer("enabled").notNull().default(1),
  /** Minimum minutes between checks. */
  intervalMinutes: integer("interval_minutes").notNull().default(360),
  /** Verdicts that trigger an alert (comma separated). */
  alertOn: text("alert_on").notNull().default("degrading,poor,unusable"),
  channels: integer("channels").notNull().default(3),
  sampleMs: integer("sample_ms").notNull().default(8000),
  lastRunAt: timestamp("last_run_at"),
  lastVerdict: text("last_verdict"),
  lastScore: real("last_score"),
  lastTrend: text("last_trend"),
  lastAlertAt: timestamp("last_alert_at"),
  lastAlertReason: text("last_alert_reason"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ── Proxy pool (validation + egress) ──
export const proxies = pgTable("proxies", {
  id: serial("id").primaryKey(),
  /** host:port, optionally with credentials attached. */
  value: text("value").notNull(),
  /** Persisted parse result: "host:port (auth)" — never the password. */
  display: text("display").notNull(),
  enabled: integer("enabled").notNull().default(1),
  lastOk: integer("last_ok"),
  lastLatencyMs: integer("last_latency_ms"),
  lastError: text("last_error"),
  lastCheckedAt: timestamp("last_checked_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Home Assistant settings (global)
export const settings = pgTable("settings", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: text("value"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});
