/**
 * Wave 1–3 unit suite: pure logic that does not need a network or a database.
 *
 *   npm run test:waves
 *
 * Covers: MAC list parsing, proxy parsing/redaction, label-mismatch detection,
 * user-agent rotation candidates, parallel helpers (pMapLimit/HostRateLimiter),
 * history maths (EWMA/trend/degradation), ffmpeg stderr parsers, thumbnail-store
 * name safety, Xtream URL parsing, and the score caps (freeze/black/mismatch).
 *
 * The suite requires no real ffmpeg binary or GPU: parsers use captured stderr
 * and Linux VAAPI retry behavior uses a small fake ffmpeg executable.
 */

import { promises as fs, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { abortSubscriberCount, onAbort } from "../src/lib/abort";
import {
  mergeOutputFieldOrder,
  moveItem,
  parseOutputFieldOrderSetting,
  sanitizeOutputFieldOrder,
  serializeOutputFieldOrder,
} from "../src/lib/field-order";
import { buildCsv, escapeCsvField, isCsvSafeHeader, toCsvRow } from "../src/lib/csv";
import { parseMacList, normalizeMac } from "../src/lib/mac-list";
import { parseProxy, parseProxyList, redactProxy } from "../src/lib/proxy";
import { detectLabelMismatch, parseLabelClaim } from "../src/lib/label-mismatch";
import { buildUserAgentCandidates, DEFAULT_USER_AGENTS } from "../src/lib/user-agents";
import { HostRateLimiter, hostOf, pMapLimit } from "../src/lib/parallel";
import { computeEwma, computeTrend, detectDegradation, summariseHistory, type ProbeRun } from "../src/lib/quality-history";
import {
  analyzePicture,
  captureThumbnail,
  describeAllFailures,
  detectFfmpeg,
  ffmpegCandidates,
  parseBlackIntervals,
  parseFreezeIntervals,
  parseFfmpegStats,
  parseHardwareAccelerators,
  resetFfmpegDetection,
} from "../src/lib/ffmpeg-tools";
import { deleteThumbnail, readThumbnail, saveThumbnail, thumbnailStoreInfo } from "../src/lib/thumbnail-store";
import { summariseThumbnails, thumbnailLogLines, type ThumbnailOutcome } from "../src/lib/thumbnail-report";
import { parseXtreamUrl, xtreamStreamUrl } from "../src/lib/xtream-streams";
import { detectStreamProtocol, probeStream, scoreStreamProbe, type StreamProbeResult } from "../src/lib/stream-probe";
import {
  extractPortalExpiry,
  extractPortalFields,
  isMeaningfulExpiryValue,
  parsePortalDate,
} from "../src/lib/portal-result-fields";
import { expiryPassesFilter, isUnlimitedDate, parseStalkerDate } from "../src/lib/filters";
import {
  declaredConnectionLimit,
  formatParallelStreams,
  isConnectionLimitRefusal,
  isThrottleSignal,
  measureParallelCapacity,
  parallelTargetLimit,
  streamSustained,
  type ParallelStreamCapacity,
} from "../src/lib/parallel-streams";
import { createServer } from "node:http";

let passed = 0;
let failed = 0;

/** Suite body: an async main so the file works under the repo's CJS tsx target. */
async function main() {

function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title: string) {
  console.log(`\n${title}`);
}

// ============================================================================
// Output field ordering
// ============================================================================
section("Output field ordering");
{
  const initialOrder = ["macAddress", "expireDate", "quality", "serverLocation"];
  check(
    "moves a dragged output field to the target position",
    moveItem(initialOrder, "serverLocation", "expireDate").join(",") ===
      "macAddress,serverLocation,expireDate,quality"
  );
  check(
    "does not change field order when the drag source or target is missing",
    moveItem(initialOrder, "unknown", "expireDate").join(",") === initialOrder.join(",")
  );

  // The order is stored in the settings table, so it must round-trip and merge
  // cleanly with the field list of the running release.
  const allKeys = ["macAddress", "portalUrl", "expireDate", "quality", "serverLocation"];
  check(
    "keeps the stored order and appends fields the save predates",
    mergeOutputFieldOrder(allKeys, ["quality", "macAddress"]).join(",") ===
      "quality,macAddress,portalUrl,expireDate,serverLocation"
  );
  check(
    "drops unknown keys from a stored order",
    mergeOutputFieldOrder(allKeys, ["gone", "macAddress", "gone"]).join(",") ===
      "macAddress,portalUrl,expireDate,quality,serverLocation"
  );
  check(
    "stored order round-trips through the settings value",
    parseOutputFieldOrderSetting(
      serializeOutputFieldOrder(["quality", "macAddress", "expireDate"])
    ).join(",") === "quality,macAddress,expireDate"
  );
  check(
    "reads a hand-edited whitespace/comma separated order",
    parseOutputFieldOrderSetting(" quality , macAddress\nexpireDate ").join(",") ===
      "quality,macAddress,expireDate"
  );
  check(
    "rejects malformed stored orders instead of throwing",
    parseOutputFieldOrderSetting("[not json").length === 0 &&
      parseOutputFieldOrderSetting("").length === 0 &&
      parseOutputFieldOrderSetting(null).length === 0
  );
  check(
    "sanitises duplicated, blank and oversized keys",
    sanitizeOutputFieldOrder([" quality ", "quality", "", 42, "x".repeat(65), "macAddress"]).join(",") ===
      "quality,macAddress"
  );
  check("an empty save clears the stored order", parseOutputFieldOrderSetting(serializeOutputFieldOrder([])).length === 0);
}

// ============================================================================
// Abort listeners (one per request must be detached when the request settles)
// ============================================================================
section("AbortSignal listener hygiene");
{
  const native = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

  const controller = new AbortController();
  check("no signal is a no-op that never throws", onAbort(undefined, () => {})() === undefined);

  const detach = onAbort(controller.signal, () => {});
  check("registering a listener is observable", abortSubscriberCount(controller.signal) === 1);
  check("one native abort listener backs all subscribers", native(controller.signal) === 1, String(native(controller.signal)));
  detach();
  check("the disposer removes the listener", abortSubscriberCount(controller.signal) === 0);

  let fired = 0;
  onAbort(controller.signal, () => {
    fired += 1;
  });
  controller.abort();
  check("an abort still reaches the listener", fired === 1, String(fired));
  check("an aborted signal keeps no native listener", native(controller.signal) === 0, String(native(controller.signal)));

  const preAborted = new AbortController();
  preAborted.abort();
  let immediate = 0;
  const noop = onAbort(preAborted.signal, () => {
    immediate += 1;
  });
  check("an already-aborted signal fires immediately", immediate === 1, String(immediate));
  check("the immediate path returns a safe no-op disposer", noop() === undefined);

  // Regression for the MaxListenersExceededWarning: 40 concurrent operations
  // (parallel MAC checks × channel probes) on the scan signal still add only
  // one native listener, and a settled operation leaves no subscriber behind.
  const shared = new AbortController();
  let notified = 0;
  const disposers: Array<() => void> = [];
  for (let i = 0; i < 40; i += 1) {
    disposers.push(
      onAbort(shared.signal, () => {
        notified += 1;
      })
    );
  }
  check("40 concurrent operations keep one native listener", native(shared.signal) === 1, String(native(shared.signal)));
  shared.abort();
  check("every concurrent operation is notified", notified === 40, String(notified));
  check("the native listener is gone after abort", native(shared.signal) === 0, String(native(shared.signal)));

  const settled = new AbortController();
  for (let i = 0; i < 50; i += 1) {
    const dispose = onAbort(settled.signal, () => {}) as () => void;
    disposers.push(dispose);
    dispose();
  }
  check("50 settled requests leave no subscriber behind", abortSubscriberCount(settled.signal) === 0);
  check("a signal without live operations has no leak", abortSubscriberCount(controller.signal) === 0);
}

// ============================================================================
// 1. BULK MAC LIST (Wave 2)
// ============================================================================
section("Bulk MAC list parsing");
{
  const parsed = parseMacList(
    [
      "# shop boxes",
      "00:1a:79:12:34:56",
      "00-1A-79-AA-BB-CC  # living room",
      "00:1A:79:12:34:56", // duplicate
      "00:11:22:33:44:55,00:11:22:33:44:66",
      "http://other.example.com/c/|00:1A:79:DE:AD:BE",
      "not-a-mac",
    ].join("\n")
  );
  check("normalises upper-case colon form", parsed.macs.includes("00:1A:79:12:34:56"));
  check("accepts dash separators", parsed.macs.includes("00:1A:79:AA:BB:CC"));
  check("de-duplicates", parsed.macs.filter((mac) => mac === "00:1A:79:12:34:56").length === 1);
  check("splits comma-separated entries", parsed.macs.length === 4, parsed.macs.join(","));
  check("routes portal|mac pairs to foreignPortalEntries", parsed.foreignPortalEntries.length === 1);
  check("reports invalid entries", parsed.invalid.length === 1);
  check("normalizeMac rejects nonsense", normalizeMac("hello") === null);
  const capped = parseMacList(Array.from({ length: 20 }, (_, index) => `00:1A:79:00:00:${index.toString(16).padStart(2, "0")}`).join("\n"), 5);
  check("honours the entry cap", capped.macs.length === 5);
}

// ============================================================================
// 2. PROXY POOL (Wave 2)
// ============================================================================
section("Proxy parsing");
{
  const plain = parseProxy("127.0.0.1:8888");
  check("parses host:port", plain?.host === "127.0.0.1" && plain?.port === 8888);
  check("plain proxy has no credentials", plain?.username === null && plain?.password === null);
  const auth = parseProxy("user:secret@proxy.example.com:8080");
  check("parses credentials", auth?.username === "user" && auth?.password === "secret");
  check("redaction hides the password", !!auth && !redactProxy(auth).includes("secret") && redactProxy(auth).includes("(auth)"));
  check("defaults the port when omitted", parseProxy("proxy.example.com")?.port === 8080);
  check("rejects garbage", parseProxy("!! not a proxy !!") === null);
  const list = parseProxyList("a.example.com:1\nb.example.com:2\na.example.com:1\n");
  check("de-duplicates a pool", list.length === 2);
  const big = parseProxyList(Array.from({ length: 80 }, (_, index) => `h${index}.example.com:8080`).join("\n"));
  check("caps the pool at 50", big.length === 50);
}

// ============================================================================
// 3. LABEL MISMATCH (Wave 1)
// ============================================================================
section("Label vs. measured mismatch");
{
  check("parses a 4K claim", parseLabelClaim("SKY SPORTS 4K UHD")?.height === 2160);
  check("parses FHD", parseLabelClaim("CNN FHD")?.height === 1080);
  check("ignores channels without a claim", parseLabelClaim("BBC One") === null);
  check("flags 4K label at 720p", !!detectLabelMismatch("SKY SPORTS 4K", { height: 720, videoBitrateMbps: 4 }));
  check("accepts an honest 1080p FHD label", detectLabelMismatch("CNN FHD", { height: 1080, videoBitrateMbps: 6 }) === null);
  check("flags a 4K label at 4 Mbps when height is unknown", !!detectLabelMismatch("Movie 4K", { height: null, videoBitrateMbps: 4 }));
  check("flags an FHD label at 1.5 Mbps when height is unknown", !!detectLabelMismatch("Movie FHD", { height: null, videoBitrateMbps: 1.5 }));
  check("honest HD bitrate is not flagged", detectLabelMismatch("Movie HD", { height: null, videoBitrateMbps: 2 }) === null);
  check("says nothing without a measurement", detectLabelMismatch("Movie 4K", { height: null, videoBitrateMbps: null }) === null);
}

// ============================================================================
// 4. USER AGENTS (Wave 1)
// ============================================================================
section("User-agent rotation");
{
  check("has sensible defaults", DEFAULT_USER_AGENTS.length >= 4);
  const candidates = buildUserAgentCandidates("Custom/1.0", ["Extra/2.0"]);
  check("remembered UA is tried first", candidates[0] === "Custom/1.0");
  check("custom entries come next", candidates[1] === "Extra/2.0");
  // A configured list replaces (not extends) the defaults…
  check("configured list replaces the defaults", !candidates.includes(DEFAULT_USER_AGENTS[1]));
  // …while an empty configuration keeps the built-ins available.
  check("built-ins are used when nothing is configured", buildUserAgentCandidates(null, []).includes(DEFAULT_USER_AGENTS[0]));
  check(
    "no duplicates when remembered is built-in",
    buildUserAgentCandidates(DEFAULT_USER_AGENTS[0], []).filter((ua) => ua === DEFAULT_USER_AGENTS[0]).length === 1
  );
}

// ============================================================================
// 5. PARALLEL HELPERS (Wave 2)
// ============================================================================
section("Capped concurrency");
{
  let active = 0;
  let peak = 0;
  const items = Array.from({ length: 12 }, (_, index) => index);
  const results = await pMapLimit(items, 3, async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return item * 2;
  });
  check("returns all results in order", results.join(",") === items.map((item) => item * 2).join(","));
  check("never exceeds the limit", peak <= 3, `peak ${peak}`);

  check("hostOf extracts the hostname", hostOf("http://portal.example.com:8080/c/") === "portal.example.com");
  const limiter = new HostRateLimiter(50);
  const started = Date.now();
  await Promise.all([limiter.wait("a.example.com"), limiter.wait("a.example.com"), limiter.wait("b.example.com")]);
  const elapsed = Date.now() - started;
  check("rate limiter spaces same-host requests", elapsed >= 40, `${elapsed} ms`);
}

// ============================================================================
// 6. HISTORY MATHS (Wave 2)
// ============================================================================
section("Probe history (EWMA / trend / degradation)");
{
  check("EWMA ignores nulls", computeEwma([null, 5, null, 5]) === 5);
  check("EWMA weights recent runs", (computeEwma([10, 0]) ?? 0) === 7);
  check("EWMA returns null with no data", computeEwma([null, null]) === null);
  check("trend needs four runs", computeTrend([8, 8, 8]) === "insufficient_data");
  check("detects improvement", computeTrend([4, 4, 8, 8]) === "improving");
  check("detects degradation", computeTrend([8, 8, 4, 4]) === "degrading");
  check("small wobble is stable", computeTrend([7, 7.2, 7.1, 7.3]) === "stable");

  const makeRun = (overall: number | null): ProbeRun => ({
    id: 1,
    resultId: 1,
    measuredAt: new Date().toISOString(),
    overall,
    speed: null,
    quality: null,
    stability: null,
    verdict: null,
    throughputMbps: null,
    requiredMbps: null,
    channelsPlayable: null,
    channelsProbed: null,
  });
  const summary = summariseHistory([makeRun(4), makeRun(6), makeRun(8)]);
  check("summary reports best/worst", summary.bestOverall === 8 && summary.worstOverall === 4);
  const healthy = detectDegradation([makeRun(8), makeRun(8.2), makeRun(7.9)]);
  check("stable history is not a degradation", healthy.degraded === false);
  const dropped = detectDegradation([makeRun(8), makeRun(8), makeRun(4)]);
  check("large drop triggers degradation", dropped.degraded === true && (dropped.drop ?? 0) >= 1.5);
  check("single run cannot degrade", detectDegradation([makeRun(1)]).degraded === false);
}

// ============================================================================
// 7. FFMPEG STDERR PARSERS (Wave 2) — no ffmpeg binary required
// ============================================================================
section("ffmpeg output parsers");
{
  const stderr = [
    "[freezedetect @ 0x55] lavfi.freezedetect.freeze_start: 3.2",
    "[freezedetect @ 0x55] lavfi.freezedetect.freeze_duration: 6.4",
    "[freezedetect @ 0x55] lavfi.freezedetect.freeze_end: 9.6",
    "[blackdetect @ 0x55] black_start:0 black_end:2.5 black_duration:2.5",
    "frame=  240 fps= 30 q=-0.0 size=N/A time=00:00:08.00 bitrate= 4096.0kbits/s",
    "frame=  480 fps= 25 q=-0.0 size=N/A time=00:00:16.00 bitrate= 3500.4kbits/s",
  ].join("\n");

  const freezes = parseFreezeIntervals(stderr);
  check("parses a freeze interval", freezes.length === 1 && freezes[0].durationSec === 6.4);
  const blacks = parseBlackIntervals(stderr);
  check("parses a black interval", blacks.length === 1 && blacks[0].durationSec === 2.5);
  const stats = parseFfmpegStats(stderr);
  check("takes the last fps figure", stats.fps === 25);
  check("takes the last duration", stats.durationSec === 16, String(stats.durationSec));
  check("takes the frame count", stats.frames === 480);
  check("parses a partial stream (no freeze lines)", parseFreezeIntervals("frame=1 fps=25").length === 0);
}

// ============================================================================
// 7b. VAAPI DETECTION + SOFTWARE RETRY (no real FFmpeg/GPU needed)
// ============================================================================
section("FFmpeg VAAPI detection and software retry");
{
  const hwaccels = ["Hardware acceleration methods:", "vaapi", "vdpau", ""].join(String.fromCharCode(13, 10));
  check(
    "parses FFmpeg hardware accelerators across CRLF output",
    parseHardwareAccelerators(hwaccels).join(",") === "vaapi,vdpau"
  );

  if (process.platform === "linux") {
    const tempDir = mkdtempSync(join(tmpdir(), "macattack-ffmpeg-test-"));
    const fakeBinary = join(tempDir, "ffmpeg-mock");
    const fakeDevice = join(tempDir, "renderD128");
    const callLog = join(tempDir, "calls.log");
    const originalEnv = {
      FFMPEG_PATH: process.env.FFMPEG_PATH,
      MACATTACK_FFMPEG_DRI_DEVICE: process.env.MACATTACK_FFMPEG_DRI_DEVICE,
      MACATTACK_FFMPEG_HWACCEL: process.env.MACATTACK_FFMPEG_HWACCEL,
      MACATTACK_TEST_FFMPEG_LOG: process.env.MACATTACK_TEST_FFMPEG_LOG,
    };

    try {
      writeFileSync(
        fakeBinary,
        String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$MACATTACK_TEST_FFMPEG_LOG"
if [ "$2" = "-version" ]; then
  printf 'ffmpeg version mock-7.1\n'
  exit 0
fi
if [ "$2" = "-hwaccels" ]; then
  printf 'Hardware acceleration methods:\nvaapi\n'
  exit 0
fi
case " $* " in
  *" -hwaccel vaapi "*)
    printf 'VAAPI device initialization failed\n' >&2
    exit 1
    ;;
esac
case " $* " in
  *" -f image2 "*)
    printf '\377\330mock-jpeg'
    exit 0
    ;;
esac
printf 'frame=   90 fps= 30 q=-0.0 size=N/A time=00:00:03.00 bitrate=N/A\n' >&2
exit 0
`
      );
      chmodSync(fakeBinary, 0o755);
      writeFileSync(fakeDevice, "device stub");
      process.env.FFMPEG_PATH = fakeBinary;
      process.env.MACATTACK_FFMPEG_DRI_DEVICE = fakeDevice;
      process.env.MACATTACK_FFMPEG_HWACCEL = "auto";
      process.env.MACATTACK_TEST_FFMPEG_LOG = callLog;
      resetFfmpegDetection();

      const availability = await detectFfmpeg();
      check(
        "detects VAAPI only when the binary and an accessible device are present",
        availability.available && availability.hardwareAcceleration === "vaapi" && availability.hardwareDevice === fakeDevice
      );

      const analysis = await analyzePicture("https://mock.example/live.ts", { seconds: 3, timeoutMs: 2000 });
      check("retries failed VAAPI decoding in software", analysis.analyzed && analysis.tool.includes("software fallback"));
      const decodeCalls = readFileSync(callLog, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.includes("https://mock.example/live.ts"));
      check(
        "software retry drops the VAAPI arguments",
        decodeCalls.length === 2 && decodeCalls[0].includes("-hwaccel vaapi") && !decodeCalls[1].includes("-hwaccel vaapi")
      );

      const thumbnail = await captureThumbnail("https://mock.example/live.ts", { timeoutMs: 2000 });
      check(
        "thumbnail capture retries failed VAAPI decoding and returns JPEG",
        thumbnail.ok && thumbnail.jpeg?.[0] === 0xff && thumbnail.jpeg?.[1] === 0xd8
      );
      const thumbnailCalls = readFileSync(callLog, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.includes("https://mock.example/live.ts") && line.includes("-frames:v 1"));
      check(
        "thumbnail software retry drops the VAAPI arguments",
        thumbnailCalls.length === 2 && thumbnailCalls[0].includes("-hwaccel vaapi") && !thumbnailCalls[1].includes("-hwaccel vaapi")
      );

      // A scan reuses one AbortSignal for all ffmpeg runs; each finished run
      // must detach its listener (MaxListenersExceededWarning regression).
      const scanSignal = new AbortController();
      for (let run = 0; run < 12; run += 1) {
        await captureThumbnail("https://mock.example/live.ts", { timeoutMs: 2000, signal: scanSignal.signal });
      }
      const ffmpegNative = getEventListeners(scanSignal.signal, "abort").length;
      check("12 ffmpeg runs leave no subscriber behind", abortSubscriberCount(scanSignal.signal) === 0, String(abortSubscriberCount(scanSignal.signal)));
      check("12 ffmpeg runs keep a single native listener", ffmpegNative === 1, String(ffmpegNative));
      let ffmpegAbortNotified = 0;
      onAbort(scanSignal.signal, () => {
        ffmpegAbortNotified += 1;
      });
      scanSignal.abort();
      check("the ffmpeg signal still aborts afterwards", ffmpegAbortNotified === 1, String(ffmpegAbortNotified));
    } catch (error) {
      check("runs the fake FFmpeg hardware-fallback probe", false, error instanceof Error ? error.message : String(error));
    } finally {
      resetFfmpegDetection();
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  } else {
    check("skips the Linux-only fake FFmpeg process test", true);
  }
}

// ============================================================================
// 7c. FFMPEG CANDIDATE FALLBACK (a wrong FFMPEG_PATH must not mask PATH)
// ============================================================================
section("FFmpeg candidate fallback");
{
  const originalFfmpegPath = process.env.FFMPEG_PATH;
  try {
    delete process.env.FFMPEG_PATH;
    check(
      "falls back to PATH and absolute locations when FFMPEG_PATH is unset",
      ffmpegCandidates().join(",") === "ffmpeg,/usr/bin/ffmpeg,/usr/local/bin/ffmpeg"
    );

    process.env.FFMPEG_PATH = "/custom/ffmpeg";
    check(
      "tries an explicit FFMPEG_PATH first",
      ffmpegCandidates()[0] === "/custom/ffmpeg" && ffmpegCandidates().includes("ffmpeg")
    );

    process.env.FFMPEG_PATH = "ffmpeg";
    check(
      "de-duplicates an override that equals a fallback",
      ffmpegCandidates().filter((candidate) => candidate === "ffmpeg").length === 1
    );

    // Pure failure strings: the dashboard shows these, so they must name the
    // override, every tried path, and the fix for each environment.
    process.env.FFMPEG_PATH = "/nonexistent/ffmpeg-xyz";
    const localReason = describeAllFailures(
      [
        { binary: "/nonexistent/ffmpeg-xyz", code: "ENOENT", message: "spawn ENOENT" },
        { binary: "ffmpeg", code: "ENOENT", message: "spawn ENOENT" },
      ],
      false
    );
    check("failure reason names a wrong FFMPEG_PATH", localReason.includes("/nonexistent/ffmpeg-xyz"));
    check("failure reason lists every tried path", localReason.includes('"ffmpeg"'));
    check("local failure reason suggests a fix", /install|re-check/i.test(localReason));
    const containerReason = describeAllFailures(
      [
        { binary: "/nonexistent/ffmpeg-xyz", code: "ENOENT", message: "spawn ENOENT" },
        { binary: "ffmpeg", code: "ENOENT", message: "spawn ENOENT" },
      ],
      true
    );
    check("container failure reason points at the older image", /older image|update\.sh/i.test(containerReason));
  } finally {
    if (originalFfmpegPath === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = originalFfmpegPath;
  }

  // A stale FFMPEG_PATH plus a working `ffmpeg` on PATH must still detect.
  if (process.platform !== "win32") {
    const tempDir = mkdtempSync(join(tmpdir(), "macattack-ffmpeg-fallback-"));
    const originalEnv = {
      FFMPEG_PATH: process.env.FFMPEG_PATH,
      PATH: process.env.PATH,
      MACATTACK_FFMPEG_HWACCEL: process.env.MACATTACK_FFMPEG_HWACCEL,
    };
    try {
      writeFileSync(
        join(tempDir, "ffmpeg"),
        String.raw`#!/bin/sh
if [ "$2" = "-version" ]; then
  printf 'ffmpeg version mock-fallback-1.0\n'
  exit 0
fi
if [ "$2" = "-hwaccels" ]; then
  printf 'Hardware acceleration methods:\nvdpau\n'
  exit 0
fi
exit 1
`
      );
      chmodSync(join(tempDir, "ffmpeg"), 0o755);
      process.env.PATH = `${tempDir}${delimiter}${process.env.PATH || ""}`;
      process.env.FFMPEG_PATH = join(tempDir, "definitely-not-here-ffmpeg");
      process.env.MACATTACK_FFMPEG_HWACCEL = "none";
      resetFfmpegDetection();

      const availability = await detectFfmpeg();
      check(
        "detection falls through a wrong FFMPEG_PATH to PATH",
        availability.available && availability.path === "ffmpeg",
        `available=${availability.available} path=${availability.path}`
      );
      check("successful detection keeps the version", availability.version === "mock-fallback-1.0");
      check(
        "successful detection records every tried path",
        availability.triedPaths[0] === process.env.FFMPEG_PATH && availability.triedPaths.includes("ffmpeg")
      );
    } catch (error) {
      check("falls back to PATH when FFMPEG_PATH is wrong", false, error instanceof Error ? error.message : String(error));
    } finally {
      resetFfmpegDetection();
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  } else {
    check("skips the PATH-fallback probe on Windows", true);
  }
}

// ============================================================================
// 8. SCORE CAPS (Wave 2)
// ============================================================================
section("Score caps for hard evidence");
{
  const baseProbe: StreamProbeResult = {
    url: "http://example.com/live.ts",
    finalUrl: "http://example.com/live.ts",
    redirectChain: [],
    status: "measured",
    httpStatus: 200,
    contentType: "video/mp2t",
    container: "mpegts",
    requiredMbps: 4,
    requiredMbpsSource: "segment-mean",
    sustainedMbps: 12,
    peakMbps: 14,
    minSampleMbps: 10,
    throughputCoefficientOfVariation: 0.05,
    throughputSamples: [],
    maxGapMs: 120,
    sampleWindowMs: 8000,
    bytesRead: 12_000_000,
    timings: { dnsMs: 5, tcpMs: 10, tlsMs: 20, firstByteMs: 120, ttfbMs: 120 },
    hls: null,
    ts: null,
    resolution: { width: 1920, height: 1080, label: "1080p" },
    videoCodec: "h264",
    audioCodec: "aac",
    drm: null,
    retryCount: 0,
    protocol: "http",
    viaProxy: null,
    errors: [],
    warnings: [],
    notes: [],
    measuredAt: new Date().toISOString(),
  } satisfies StreamProbeResult;

  const clean = scoreStreamProbe(baseProbe);
  check("a clean stream scores highly", (clean.overall ?? 0) >= 7, String(clean.overall));

  const frozen = scoreStreamProbe(baseProbe, {
    picture: { analyzed: true, frozenDetected: true, blackDetected: false, frozenDurationSec: 6, blackDurationSec: 0, fps: 25, videoBitrateMbps: 4 },
  });
  check("frozen picture caps stability", (frozen.stability ?? 10) <= 1.5, String(frozen.stability));
  check("frozen picture caps quality", (frozen.quality ?? 10) <= 5, String(frozen.quality));
  check("frozen picture is flagged", frozen.frozen === true);

  const black = scoreStreamProbe(baseProbe, {
    picture: { analyzed: true, frozenDetected: false, blackDetected: true, frozenDurationSec: 0, blackDurationSec: 5, fps: 25, videoBitrateMbps: 4 },
  });
  check("black picture caps stability", (black.stability ?? 10) <= 2.5, String(black.stability));

  const mislabeled = scoreStreamProbe(baseProbe, { labelMismatch: "Label says 4K but the stream delivers 720p" });
  check("label mismatch caps quality", (mislabeled.quality ?? 10) <= 6, String(mislabeled.quality));
  check(
    "label mismatch is surfaced to the user",
    mislabeled.penalties.some((line) => line.toLowerCase().includes("label"))
  );
  check("bitrate-only mismatch is detected when no height is known", !!detectLabelMismatch("Movie HD", { height: null, videoBitrateMbps: 1 }));
}

// ============================================================================
// 8b. NON-HTTP TRANSPORT LIVENESS (Wave 3)
// ============================================================================
section("RTSP / RTMP / UDP handling");
{
  check("classifies rtsp", detectStreamProtocol("rtsp://host:554/live/1") === "rtsp");
  check("classifies rtmp", detectStreamProtocol("rtmp://host/app/stream") === "rtmp");
  check("classifies udp", detectStreamProtocol("udp://@239.0.0.1:1234") === "udp");
  check("classifies http", detectStreamProtocol("http://host/live.ts") === "http");

  // A closed port on the loopback interface must be reported as unreachable,
  // and a UDP URL as unverifiable — never as "measured".
  const dead = await probeStream("rtsp://127.0.0.1:1/dead", { timeoutMs: 1500 });
  check("dead RTSP host is not measured", dead.status !== "measured", dead.status);
  check("dead RTSP reports the transport", dead.protocol === "rtsp");
  check("dead RTSP surfaces an error", dead.errors.length > 0);

  const udp = await probeStream("udp://@239.1.2.3:5000", { timeoutMs: 1500 });
  check("UDP is honestly unverifiable", udp.status === "unverifiable", udp.status);
  check("UDP carries no fabricated speeds", udp.sustainedMbps === null && udp.requiredMbps === null);

  const ftp = await probeStream("ftp://host/file.ts", { timeoutMs: 1500 });
  check("unknown schemes stay unsupported", ftp.status === "unsupported_scheme", ftp.status);
}

// ============================================================================
// CSV EXPORT: quoting + comma-free headers
// ============================================================================
// Regression: the CSV header row was joined unquoted and one header
// ("Stream Time to First Byte (ms, median)") contained a comma, so the header
// had one cell more than every data row and all following columns shifted.
section("CSV export");
{
  check("escapes quotes by doubling them", escapeCsvField('say "hi"') === '"say ""hi"""');
  check("keeps commas and newlines inside one quoted cell", escapeCsvField("a,b\nc") === '"a,b\nc"');
  check("coerces null/undefined/numbers", escapeCsvField(null) === '""' && escapeCsvField(undefined) === '""' && escapeCsvField(42) === '"42"');
  check("header row is quoted like data rows", toCsvRow(["A,B", "C"]) === '"A,B","C"');

  // Parse the built CSV back (quoted cells, doubled quotes, embedded
  // newline) and prove every row has exactly the header's column count.
  const parseCsv = (text: string): string[][] => {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let quoted = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
        else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ",") { row.push(cell); cell = ""; }
      else if (ch === "\n") { row.push(cell); cell = ""; rows.push(row); row = []; }
      else cell += ch;
    }
    row.push(cell);
    rows.push(row);
    return rows;
  };
  const doc = buildCsv(
    ["MAC Address", "Stream Time to First Byte median (ms)", "Quality"],
    [["00:1A:79:AA:BB:CC", 123, 'good, "very"\nstable'], ["00:1A:79:DD:EE:FF", null, "poor"]]
  );
  const parsed = parseCsv(doc);
  check("every CSV row has the header column count", parsed.length === 3 && parsed.every((r) => r.length === 3), JSON.stringify(parsed.map((r) => r.length)));
  check("CSV values round-trip commas/quotes/newlines", parsed[1][2] === 'good, "very"\nstable' && parsed[2][1] === "");
  check("comma-free header rule accepts the fixed name", isCsvSafeHeader("Stream Time to First Byte median (ms)"));
  check("comma-free header rule rejects the old name", !isCsvSafeHeader("Stream Time to First Byte (ms, median)"));

  // Check for more of the same: every export/table header defined in the
  // download route's fieldMap and in page.tsx AVAILABLE_FIELDS must obey
  // the no-comma/no-quote/no-newline header rule.
  const downloadSource = readFileSync(join(process.cwd(), "src/app/api/scan/download/route.ts"), "utf8");
  const fieldMapBlock = downloadSource.slice(downloadSource.indexOf("const fieldMap"), downloadSource.indexOf("\n    };", downloadSource.indexOf("const fieldMap")));
  const fieldMapHeaders = [...fieldMapBlock.matchAll(/:\s*"([^"]*)"/g)].map((m) => m[1]);
  const pageSource = readFileSync(join(process.cwd(), "src/app/page.tsx"), "utf8");
  const fieldsBlock = pageSource.slice(pageSource.indexOf("const AVAILABLE_FIELDS"), pageSource.indexOf("\n];", pageSource.indexOf("const AVAILABLE_FIELDS")));
  const pageHeaders = [...fieldsBlock.matchAll(/label:\s*"([^"]*)"/g)].map((m) => m[1]);
  check("header audit extracted the download headers", fieldMapHeaders.length >= 40, `${fieldMapHeaders.length}`);
  check("header audit extracted the page headers", pageHeaders.length >= 40, `${pageHeaders.length}`);
  const badDownload = fieldMapHeaders.filter((h) => !isCsvSafeHeader(h));
  const badPage = pageHeaders.filter((h) => !isCsvSafeHeader(h));
  check("no download header contains comma/quote/newline", badDownload.length === 0, badDownload.join(" | "));
  check("no page field label contains comma/quote/newline", badPage.length === 0, badPage.join(" | "));
}

// ============================================================================
// 9. THUMBNAIL STORE SAFETY (Wave 2)
// ============================================================================
section("Thumbnail store");
{
  const saved = await saveThumbnail("wave-test-frame", Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  check("saves a valid name", typeof saved === "string" && saved.endsWith(".jpg"));
  if (saved) {
    const roundTrip = await readThumbnail(saved);
    check("reads back the bytes", !!roundTrip && roundTrip.length === 4);
  }
  // Reproduce a mounted directory that exists (mkdir succeeds), but rejects
  // the JPEG write. This must fall back just like a mkdir failure does.
  const originalWriteFile = fs.writeFile;
  let rejectedPrimaryWrite = false;
  fs.writeFile = async (...args: Parameters<typeof fs.writeFile>) => {
    if (!rejectedPrimaryWrite) {
      rejectedPrimaryWrite = true;
      throw Object.assign(new Error("read-only thumbnail mount"), { code: "EACCES" });
    }
    return originalWriteFile(...args);
  };
  let fallback: string | null = null;
  try {
    fallback = await saveThumbnail("wave-test-readonly", Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    check("write failure retries in the fallback directory", rejectedPrimaryWrite && fallback !== null);
    check("fallback JPEG can be served", !!fallback && (await readThumbnail(fallback))?.length === 4);
    const info = await thumbnailStoreInfo();
    check("write failure reports fallback and reason", info.usingFallback && !!info.lastError?.includes("read-only thumbnail mount"));
    const summary = await summariseThumbnails(true, true, []);
    check("capture summary uses actual fallback after a write failure", summary.dir === info.fallbackDir && !!summary.storeWarning);
  } finally {
    fs.writeFile = originalWriteFile;
    if (fallback) await deleteThumbnail(fallback);
  }
  check("rejects path traversal", (await readThumbnail("../../etc/passwd")) === null);
  check("rejects unknown files", (await readThumbnail("definitely-not-here.jpg")) === null);
  const storeInfo = await thumbnailStoreInfo();
  check("store info reports writability", typeof storeInfo.writable === "boolean");
  check("store info names the fallback directory", storeInfo.fallbackDir.includes("macattack-thumbnails"), storeInfo.fallbackDir);
  // The panel/log must name the ids this process really runs as (the bundled
  // compose file overrides the image's 1001), and say which directory new
  // captures are effectively written to.
  check("store info reports the real runtime uid/gid", storeInfo.uid === (process.getuid?.() ?? null) && storeInfo.gid === (process.getgid?.() ?? null), `${storeInfo.uid}:${storeInfo.gid}`);
  check("store info reports the effective write directory", storeInfo.effectiveDir === (storeInfo.usingFallback ? storeInfo.fallbackDir : storeInfo.dir), storeInfo.effectiveDir);
  check("store info counts fallback files separately", typeof storeInfo.fallbackFileCount === "number" && storeInfo.fallbackFileCount >= 0);
  {
    let probeLeftBehind = false;
    try { readFileSync(join(storeInfo.dir, `.macattack-write-test-${process.pid}`)); probeLeftBehind = true; } catch { /* absent = good */ }
    check("writability probe file is cleaned up", !probeLeftBehind);
  }
  if (saved) await deleteThumbnail(saved);
}

// ============================================================================
// Thumbnail outcomes: the scan log must say where files went (or why not)
// ============================================================================
section("Thumbnail reporting");
{
  const saved: ThumbnailOutcome[] = [
    { channel: "(NL) NPO 1", name: "001A79D92B61-0-123.jpg", ok: true, detail: "001A79D92B61-0-123.jpg in /app/data/thumbnails" },
    { channel: "(NL) NPO 2", name: "001A79D92B61-1-124.jpg", ok: true, detail: "001A79D92B61-1-124.jpg in /app/data/thumbnails" },
    { channel: "(NL) NPO 3", name: null, ok: false, detail: "no frame decoded within 20s (stream offline, DRM-protected or refusing another connection)" },
  ];
  const summary = await summariseThumbnails(true, true, saved);
  check("summary keeps every outcome", summary.outcomes.length === 3);
  check("summary points at the directory used", typeof summary.dir === "string" && summary.dir.length > 0, summary.dir ?? "");

  const lines = thumbnailLogLines(summary);
  const joined = lines.map((line) => `${line.level}: ${line.message}`).join("\n");
  check("logs the saved thumbnail count", /Thumbnails saved: 2/.test(joined), joined);
  check("logs which directory the files went to", joined.includes(summary.dir ?? "%%"), joined);
  check("logs the failure reason per channel", /No thumbnail for \(NL\) NPO 3: no frame decoded/.test(joined), joined);

  const disabled = thumbnailLogLines(await summariseThumbnails(false, false, []));
  check("says when thumbnails are switched off", disabled.some((line) => /switched off/i.test(line.message)));

  const noneAttempted = thumbnailLogLines(await summariseThumbnails(true, true, []));
  check("explains when nothing was attempted", noneAttempted.some((line) => /no channel returned a playable link/i.test(line.message)));

  // An unusable data directory must be reported instead of silently writing to
  // the fallback (the "empty data directory" report this test comes from).
  const originalDataDir = process.env.MACATTACK_DATA_DIR;
  // A path under a *file* cannot be created (ENOTDIR) — deterministic stand-in
  // for a bind mount the app user cannot write.
  const blocker = join(tmpdir(), `macattack-thumbnail-blocker-${Date.now()}`);
  writeFileSync(blocker, "not a directory");
  try {
    process.env.MACATTACK_DATA_DIR = blocker;
    const fallbackSummary = await summariseThumbnails(true, true, [
      { channel: "channel", name: "x.jpg", ok: true, detail: "x.jpg in fallback" },
    ]);
    check("names the fallback directory when the data dir is unusable", fallbackSummary.storeWarning !== null, String(fallbackSummary.storeWarning));
    check("summary dir follows the fallback", (fallbackSummary.dir ?? "").includes("macattack-thumbnails"), fallbackSummary.dir ?? "");
    const warningLines = thumbnailLogLines(fallbackSummary);
    check("the fallback is a warning in the log", warningLines.some((line) => line.level === "warning" && /not writable/.test(line.message)), JSON.stringify(warningLines));
  } finally {
    if (originalDataDir === undefined) delete process.env.MACATTACK_DATA_DIR;
    else process.env.MACATTACK_DATA_DIR = originalDataDir;
    rmSync(blocker, { force: true });
  }
}

// ============================================================================
// 10. XTREAM URL PARSING (Wave 3)
// ============================================================================
section("Xtream URL parsing");
{
  const player = parseXtreamUrl("http://host.example.com:8080/player_api.php?username=bob&password=pw1");
  check("parses player_api.php", player?.username === "bob" && player?.password === "pw1");
  check("keeps the origin, drops the path", player?.base === "http://host.example.com:8080");
  const get = parseXtreamUrl("http://host.example.com:8080/get.php?username=bob&password=pw1&type=m3u_plus&output=ts");
  check("parses get.php", get?.endpoint === "get" && get?.username === "bob");
  check("requires both credentials", parseXtreamUrl("http://host.example.com:8080/get.php?username=bob") === null);
  check("rejects non-URLs", parseXtreamUrl("not a url") === null);
  check("rejects a URL with no credentials", parseXtreamUrl("http://host.example.com:8080/get.php") === null);

  const url = xtreamStreamUrl(
    { base: "http://host.example.com:8080", username: "bob", password: "pw1", endpoint: "player_api" },
    "4321",
    "ts"
  );
  check("builds a live stream URL", url === "http://host.example.com:8080/live/bob/pw1/4321.ts", url);
  const m3u8 = xtreamStreamUrl(
    { base: "http://host.example.com:8080", username: "bob", password: "pw1", endpoint: "player_api" },
    "4321",
    "m3u8"
  );
  check("builds an HLS variant URL", m3u8.endsWith("/4321.m3u8"), m3u8);
}

// ============================================================================
// 11. STALKER EXPIRY / `phone` FIELD EXTRACTION & PARSING
// ============================================================================
section("Stalker expire date extraction (from `phone` field)");
{
  // Classic Stalker bug: get_profile has expire_billing_date = "0000-00-00 00:00:00"
  // while get_main_info has the actual expiry date in `phone`.
  const profileWithZeroBilling = {
    id: "123",
    mac: "00:1A:79:11:22:33",
    phone: "",
    expire_billing_date: "0000-00-00 00:00:00",
    end_date: "0000-00-00",
  };
  const accountWithPhoneExpiry = {
    mac: "00:1A:79:11:22:33",
    phone: "March 15, 2027, 2:30 pm",
  };
  const fields1 = extractPortalFields(profileWithZeroBilling, accountWithPhoneExpiry);
  check(
    "records account.phone instead of profile.expire_billing_date zero placeholder",
    fields1.expireDate === "March 15, 2027, 2:30 pm",
    fields1.expireDate ?? "null"
  );
  check("records provenance as account.phone", fields1.provenance.expireDate === "account.phone");
  check("leaves phoneNumber empty when only Stalker `phone` is present", fields1.phoneNumber === null);

  // When get_main_info returns empty `phone` and get_profile carries `phone`,
  // profile.phone must not be overwritten by the empty string.
  const profileWithPhoneDate = {
    id: "123",
    phone: "2027-08-19 23:59:59",
    expire_billing_date: "0000-00-00 00:00:00",
  };
  const accountWithEmptyPhone = {
    mac: "00:1A:79:11:22:33",
    phone: "",
  };
  check(
    "falls back to profile.phone when account.phone is empty",
    extractPortalExpiry(profileWithPhoneDate, accountWithEmptyPhone) === "2027-08-19 23:59:59"
  );

  // When `phone` has the real expiry date and `expire_billing_date` has a stale
  // internal timestamp, `phone` (the original "phone number" field) wins.
  check(
    "prioritises `phone` over stale `expire_billing_date`",
    extractPortalExpiry(
      { expire_billing_date: "2021-01-01 00:00:00" },
      { phone: "2027-12-31" }
    ) === "2027-12-31"
  );

  // Account-only expiry aliases are provisional: the final value may come
  // from profile.phone, which has higher precedence than those aliases.
  const accountWithOldExpiryAlias = { expire_billing_date: "2026-01-01" };
  const profileWithFinalPhoneExpiry = { phone: "2027-08-19" };
  const cutoffForFinalExpiry = {
    enabled: true,
    minDate: "2027-01-01",
    includeUnlimited: false,
  };
  const provisionalAccountExpiry = extractPortalExpiry(null, accountWithOldExpiryAlias);
  const finalProfileExpiry = extractPortalFields(
    profileWithFinalPhoneExpiry,
    accountWithOldExpiryAlias
  ).expireDate;
  check(
    "account-only fallback is before cutoff but final profile.phone expiry is after it",
    !expiryPassesFilter(cutoffForFinalExpiry, provisionalAccountExpiry).pass &&
      finalProfileExpiry === "2027-08-19" &&
      expiryPassesFilter(cutoffForFinalExpiry, finalProfileExpiry).pass
  );

  // When `phone` is absent/empty and `end_date` is "0000-00-00", a real
  // `expire_billing_date` is still recovered.
  check(
    "skips zero end_date to find valid expire_billing_date",
    extractPortalExpiry(
      { end_date: "0000-00-00", expire_billing_date: "2027-06-01 00:00:00" },
      { mac: "00:1A:79:11:22:33" }
    ) === "2027-06-01 00:00:00"
  );

  // When only zero-date placeholders exist, returns "" instead of "0000-00-00 00:00:00".
  check(
    "does not record 0000-00-00 00:00:00 as an expire date",
    extractPortalExpiry(profileWithZeroBilling, accountWithEmptyPhone) === ""
  );
  check("rejects zero-date in isMeaningfulExpiryValue", !isMeaningfulExpiryValue("0000-00-00 00:00:00"));

  // Date parsing across Stalker `phone` formats.
  check("parses human-readable Stalker `phone` date", parseStalkerDate("March 15, 2027, 2:30 pm")?.toISOString().startsWith("2027-03-15") === true);
  check("parses DD-MM-YYYY Stalker `phone` date", parseStalkerDate("15-03-2027")?.toISOString().slice(0, 10) === "2027-03-15");
  check("parses DD.MM.YYYY HH:MM Stalker `phone` date", parseStalkerDate("15.03.2027 14:30")?.toISOString().slice(0, 10) === "2027-03-15");
  check("parses 15 Mar 2027", parsePortalDate("15 Mar 2027")?.toISOString().slice(0, 10) === "2027-03-15");
  check("treats 'Unlimited' as unlimited", isUnlimitedDate("Unlimited"));
  check(
    "expire filter accepts human-readable future `phone` date",
    expiryPassesFilter({ enabled: true, minDate: "2027-01-01", includeUnlimited: false }, "March 15, 2027, 2:30 pm").pass
  );
}

// ============================================================================
// 9. PARALLEL STREAM CAPACITY (OwnTV multiview-style 1→4 ramp)
// ============================================================================
section("Parallel stream capacity policy");
{
  check("declared limit parses integers", declaredConnectionLimit("2") === 2 && declaredConnectionLimit(3) === 3);
  check("declared limit treats 0 as unknown", declaredConnectionLimit(0) === null && declaredConnectionLimit("0") === null);
  check("declared limit rejects garbage", declaredConnectionLimit("abc") === null && declaredConnectionLimit("") === null && declaredConnectionLimit(null) === null && declaredConnectionLimit(undefined) === null);
  check("declared limit rejects negatives and fractions", declaredConnectionLimit(-1) === null && declaredConnectionLimit("2.5") === null);

  check("target defaults to the 4-tile multiview ceiling", parallelTargetLimit(null) === 4 && parallelTargetLimit(0) === 4);
  check("target honours a declared limit of 1", parallelTargetLimit("1") === 1);
  check("target honours a declared limit of 2", parallelTargetLimit(2) === 2);
  check("target never exceeds 4 even when declared higher", parallelTargetLimit("10") === 4);
  check("target honours an explicit smaller ceiling", parallelTargetLimit(null, 2) === 2 && parallelTargetLimit("3", 2) === 2);

  check("HTTP 458 is a connection-limit refusal", isConnectionLimitRefusal("HTTP 458"));
  check("HTTP 429 is a connection-limit refusal", isConnectionLimitRefusal("HTTP 429 Too Many Requests"));
  check("max-connections wording is a refusal", isConnectionLimitRefusal("Max connections exceeded for this account"));
  check("too-many-streams wording is a refusal", isConnectionLimitRefusal("Too many streams on this device"));
  check("HTTP 500 is not a refusal but is a throttle signal", !isConnectionLimitRefusal("HTTP 500") && isThrottleSignal("HTTP 500"));
  check("socket hang up is a throttle signal, not a refusal", isThrottleSignal("socket hang up") && !isConnectionLimitRefusal("socket hang up"));
  check("a clean error is neither", !isConnectionLimitRefusal("HTTP 404") && !isThrottleSignal("HTTP 404"));

  const probe = (overrides: Partial<StreamProbeResult>): StreamProbeResult =>
    ({
      url: "http://example.com/live.ts",
      finalUrl: "http://example.com/live.ts",
      redirectChain: [],
      status: "measured",
      httpStatus: 200,
      contentType: "video/mp2t",
      container: "mpegts",
      requiredMbps: 4,
      requiredMbpsSource: "segment-mean",
      sustainedMbps: 4,
      peakMbps: 4,
      minSampleMbps: 4,
      throughputCoefficientOfVariation: 0.02,
      throughputSamples: [],
      maxGapMs: 0,
      sampleWindowMs: 3000,
      bytesRead: 1_500_000,
      timings: { dnsMs: 1, tcpMs: 2, tlsMs: 3, ttfbMs: 10, firstByteMs: 10, firstMediaByteMs: 10 },
      hls: null,
      ts: null,
      resolution: null,
      videoCodec: null,
      audioCodec: null,
      drm: null,
      retryCount: 0,
      protocol: "http",
      viaProxy: null,
      errors: [],
      warnings: [],
      notes: [],
      measuredAt: new Date().toISOString(),
      ...overrides,
    }) satisfies StreamProbeResult;

  check("a stream at its required bitrate sustains", streamSustained(probe({})));
  check("a stream within 15% of required still sustains", streamSustained(probe({ sustainedMbps: 3.5 })));
  check("a stream below 85% of required does not sustain", !streamSustained(probe({ sustainedMbps: 3 })));
  check("an unplayable probe never sustains", !streamSustained(probe({ status: "unplayable" })));
  check("zero bytes never sustains", !streamSustained(probe({ bytesRead: 0 })));
  check("unknown required bitrate sustains on delivered throughput", streamSustained(probe({ requiredMbps: null, sustainedMbps: 2 })));

  const capacity: ParallelStreamCapacity = {
    measured: true,
    maxSustained: 3,
    target: 4,
    declaredMax: 2,
    opened: 4,
    stoppedBy: "portal_refusal",
    degradedAt: null,
    throttled: true,
    paceMs: 600,
    sampleMs: 3000,
    attempts: [],
    notes: [],
    summary: "",
  };
  const summary = formatParallelStreams(capacity);
  check("summary reports sustained/target plus declared max and refusal", summary.includes("3/4") && summary.includes("declared max 2") && summary.includes("refused"), summary);
  check("unmeasured capacity formats honestly", formatParallelStreams(null) === "not measured" && formatParallelStreams({ ...capacity, measured: false }) === "not measured");
}

section("Parallel stream capacity ramp (local server)");
{
  // Fake live TS source with a configurable concurrent-connection cap: beyond
  // the cap the server answers HTTP 458, like an Xtream panel at max_connections.
  let cap = 2;
  let active = 0;
  const chunk = Buffer.alloc(188 * 10);
  for (let i = 0; i < chunk.length; i += 188) chunk[i] = 0x47;
  const server = createServer((req, res) => {
    void req;
    if (active >= cap) {
      res.writeHead(458, { "Content-Type": "text/plain" });
      res.end("max connections");
      return;
    }
    active += 1;
    res.writeHead(200, { "Content-Type": "video/mp2t" });
    const timer = setInterval(() => {
      if (!res.destroyed) res.write(chunk);
    }, 20);
    const cleanup = () => {
      clearInterval(timer);
      active = Math.max(0, active - 1);
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const urlFor = (n: number) => `http://127.0.0.1:${port}/s${n}.ts`;
  const candidates = [1, 2, 3, 4, 5].map((n) => ({
    name: `Ch${n}`,
    resolve: async () => ({ url: urlFor(n), error: null }),
  }));

  try {
    // No declared limit, server caps at 2 concurrent: ramp must stop at 2 with
    // a portal refusal recorded, never silently claim 4.
    const capped = await measureParallelCapacity({ candidates, paceMs: 0, sampleMs: 2000, timeoutMs: 5000 });
    check("ramp measures the server cap of 2", capped.measured && capped.maxSustained === 2, JSON.stringify(capped.attempts.map((a) => `${a.sustained}/${a.opened}`)));
    check("ramp stop reason is a portal refusal at the cap", capped.stoppedBy === "portal_refusal" && capped.throttled, capped.stoppedBy);
    check("ramp summary is honest about the cap", capped.summary.includes("2/4"), capped.summary);

    // Declared max_connections=1: the budget must keep the ramp at one tile.
    cap = 10;
    const declared = await measureParallelCapacity({ candidates, declaredMax: "1", paceMs: 0, sampleMs: 2000, timeoutMs: 5000 });
    check("declared limit of 1 keeps the ramp at a single stream", declared.target === 1 && declared.maxSustained === 1, declared.summary);
    check("declared-limit run stops as declared_limit", declared.stoppedBy === "declared_limit", declared.stoppedBy);

    // create_link-style refusal on the second tile: one sustained stream stands.
    const refused = await measureParallelCapacity({
      candidates: [
        { name: "Good", resolve: async () => ({ url: urlFor(1), error: null }) },
        { name: "Refused", resolve: async () => ({ url: null, error: "HTTP 458", httpStatus: 458 }) },
      ],
      paceMs: 0,
      sampleMs: 2000,
      timeoutMs: 5000,
    });
    check("a 458 at tile 2 leaves maxSustained at 1", refused.maxSustained === 1 && refused.stoppedBy === "portal_refusal", refused.summary);

    // No candidates at all: honestly unmeasured.
    const none = await measureParallelCapacity({ candidates: [], paceMs: 0 });
    check("no candidates is unmeasured, not zero", !none.measured && none.maxSustained === null && none.stoppedBy === "no_channels");

    // Pre-aborted signal: honestly unmeasured.
    const controller = new AbortController();
    controller.abort();
    const aborted = await measureParallelCapacity({ candidates, paceMs: 0, signal: controller.signal });
    check("pre-aborted ramp is unmeasured", !aborted.measured && aborted.stoppedBy === "aborted");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ============================================================================
// SUMMARY
// ============================================================================
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
}

void main();
