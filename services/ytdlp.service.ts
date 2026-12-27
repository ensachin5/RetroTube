import fs from "node:fs";
import path from "node:path";
import { ensureYtDlpBinary } from "@/lib/binaries";
import { getEnv, type AppEnv } from "@/lib/env";
import { AppError, ERROR_CODES } from "@/lib/errors";
import type { RawYtDlpInfo } from "./format.normalizer";
import { runSpawnedCommand } from "./process.util";

function resolveTempCookieDir(): string {
  const isVercel = process.env.VERCEL === "1" || Boolean(process.env.VERCEL_ENV);
  if (!isVercel && process.env.TEMP_DIR?.startsWith("/tmp")) {
    return process.env.TEMP_DIR;
  }
  return "/tmp";
}

export function resolveYtDlpCacheDir(): string {
  const isVercel = process.env.VERCEL === "1" || Boolean(process.env.VERCEL_ENV);
  const base = isVercel ? "/tmp/retrotube" : getEnv().TEMP_DIR;
  return path.resolve(base, "ytdlp-cache");
}

let cachedCookieContent: string | null = null;
let cachedCookiePath: string | null = null;

function writeTempCookiesFile(rawContent: string): string[] {
  const normalized = rawContent.trim() + "\n";
  if (
    cachedCookiePath &&
    cachedCookieContent === normalized &&
    fs.existsSync(cachedCookiePath)
  ) {
    return ["--cookies", cachedCookiePath];
  }

  const tmpCookiePath = path.join(resolveTempCookieDir(), "retrotube-cookies.txt");
  try {
    fs.mkdirSync(path.dirname(tmpCookiePath), { recursive: true });
    fs.writeFileSync(tmpCookiePath, normalized, { encoding: "utf8", mode: 0o600 });
    cachedCookieContent = normalized;
    cachedCookiePath = tmpCookiePath;
    return ["--cookies", tmpCookiePath];
  } catch {
    return [];
  }
}

export function resolveCookiesArgs(env: AppEnv): string[] {
  if (env.YTDLP_COOKIES_FILE && fs.existsSync(env.YTDLP_COOKIES_FILE)) {
    return ["--cookies", env.YTDLP_COOKIES_FILE];
  }
  if (env.YTDLP_COOKIES_TEXT) {
    const normalized =
      !env.YTDLP_COOKIES_TEXT.includes("\n") && env.YTDLP_COOKIES_TEXT.includes("\\n")
        ? env.YTDLP_COOKIES_TEXT.replace(/\\n/g, "\n")
        : env.YTDLP_COOKIES_TEXT;
    return writeTempCookiesFile(normalized);
  }
  if (env.YTDLP_COOKIES_BASE64) {
    const decoded = Buffer.from(env.YTDLP_COOKIES_BASE64, "base64").toString("utf8");
    return writeTempCookiesFile(decoded);
  }
  if (env.YTDLP_COOKIES_FROM_BROWSER) {
    return ["--cookies-from-browser", env.YTDLP_COOKIES_FROM_BROWSER];
  }
  return [];
}

export function resolveExtractorArgs(env: AppEnv, clientOverride?: string): string[] {
  if (env.YTDLP_EXTRACTOR_ARGS) {
    return ["--extractor-args", env.YTDLP_EXTRACTOR_ARGS];
  }
  const client = clientOverride || env.YTDLP_PLAYER_CLIENT;
  if (client) {
    return ["--extractor-args", `youtube:player_client=${client};skip=translated_subs,comments,hls`];
  }
  // Default: do not hardcode player_client=android,web.
  // In modern yt-dlp, omitting player_client allows yt-dlp to use its resilient
  // multi-client default ('tv_samsung', 'visionos', 'web') which does not get blocked
  // by YouTube's android PO token requirements or cloud datacenter IP blocks.
  return ["--extractor-args", "youtube:skip=translated_subs,comments,hls"];
}

export interface DownloadProgressSample {
  pct: number;
  speed: string | null;
  etaSec: number | null;
}

export interface RawYtDlpPlaylistEntry {
  id?: string;
  title?: string;
  duration?: number | null;
  thumbnail?: string | null;
  thumbnails?: Array<{ url: string; width?: number; height?: number }>;
  url?: string;
  ie_key?: string;
  _type?: string;
  availability?: string;
}

export interface RawYtDlpPlaylistInfo {
  _type?: string;
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  uploader_id?: string;
  entries?: Array<RawYtDlpPlaylistEntry | null>;
}

const YTDLP_PROGRESS_REGEX =
  /\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?\s*\S+)?(?:\s+at\s+(\S+))?(?:\s+ETA\s+(\S+))?/i;

function parseEtaSeconds(rawEta?: string): number | null {
  if (!rawEta || rawEta === "Unknown") return null;
  const parts = rawEta.split(":").map(Number);
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!parts.every(Number.isFinite)) return null;
  return parts.reduce((total, value) => total * 60 + value, 0);
}

export function parseYtDlpProgressLine(line: string): DownloadProgressSample | null {
  const match = YTDLP_PROGRESS_REGEX.exec(line);
  if (!match?.[1]) return null;

  const pct = Number(match[1]);
  if (!Number.isFinite(pct)) return null;

  const speed = match[2] && match[2] !== "Unknown" ? match[2] : null;
  return {
    pct: Math.max(0, Math.min(100, pct)),
    speed,
    etaSec: parseEtaSeconds(match[3]),
  };
}

interface StderrErrorRule {
  patterns: readonly string[];
  code: (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
  status: number;
  message: string;
  includeStderrDetails?: boolean;
}

const YTDLP_STDERR_RULES: readonly StderrErrorRule[] = [
  {
    patterns: ["private video", "this video is private"],
    code: ERROR_CODES.PRIVATE_VIDEO,
    status: 403,
    message: "This video is private and cannot be accessed.",
  },
  {
    patterns: ["confirm your age", "age-restricted", "inappropriate for some users"],
    code: ERROR_CODES.AGE_RESTRICTED,
    status: 403,
    message: "This video is age-restricted and cannot be fetched without sign-in.",
  },
  {
    patterns: [
      "not made this video available in your country",
      "blocked it in your country",
      "geo-restricted",
      "geo restricted",
    ],
    code: ERROR_CODES.GEO_BLOCKED,
    status: 451,
    message: "This video is geo-blocked and unavailable in the server's region.",
  },
  {
    patterns: [
      "this live event will begin",
      "live stream",
      "premieres in",
      "is live",
    ],
    code: ERROR_CODES.LIVE_STREAM,
    status: 422,
    message: "Live streams and upcoming premieres cannot be downloaded.",
  },
  {
    patterns: [
      "http error 429",
      "too many requests",
      "confirm you’re not a bot",
      "confirm you're not a bot",
    ],
    code: ERROR_CODES.RATE_LIMITED,
    status: 429,
    message:
      "YouTube temporarily rate-limited requests from this server. Please try again shortly.",
    includeStderrDetails: true,
  },
  {
    patterns: ["unsupported url", "is not a valid url"],
    code: ERROR_CODES.INVALID_URL,
    status: 400,
    message: "Please enter a valid YouTube video URL.",
  },
  {
    patterns: [
      "video unavailable",
      "has been removed",
      "account associated with this video has been terminated",
    ],
    code: ERROR_CODES.VIDEO_UNAVAILABLE,
    status: 404,
    message: "This video is unavailable or has been removed.",
  },
  {
    patterns: [
      "this playlist type is unviewable",
      "unable to recognize playlist",
      "playlist does not exist",
      "the playlist does not exist",
    ],
    code: ERROR_CODES.PLAYLIST_EMPTY,
    status: 404,
    message:
      "This playlist does not exist, is private, or cannot be viewed as a batch playlist.",
  },
];

export function mapYtDlpStderrToError(stderr: string): AppError {
  const lower = stderr.toLowerCase();
  const matched = YTDLP_STDERR_RULES.find((rule) =>
    rule.patterns.some((pattern) => lower.includes(pattern)),
  );

  if (matched) {
    return new AppError({
      code: matched.code,
      status: matched.status,
      message: matched.message,
      ...(matched.includeStderrDetails && stderr
        ? { details: { stderr: stderr.slice(-500) } }
        : {}),
    });
  }

  return new AppError({
    code: ERROR_CODES.YTDLP_FAILED,
    status: 502,
    message: "Failed to fetch or download media via yt-dlp.",
    details: stderr ? { stderr: stderr.slice(-500) } : undefined,
  });
}

export const ytdlpService = {
  async inspectVideo(canonicalUrl: string, signal?: AbortSignal): Promise<RawYtDlpInfo> {
    const env = getEnv();
    const ytDlpPath = await ensureYtDlpBinary();

    const buildArgs = (options?: {
      clientOverride?: string;
      omitCookies?: boolean;
      fastInnertube?: boolean;
    }) => {
      const args = [
        "-J",
        "--ignore-config",
        "--no-playlist",
        "--no-warnings",
        "--no-check-formats",
        "--skip-download",
        "--cache-dir",
        resolveYtDlpCacheDir(),
        "--no-write-comments",
        "--no-write-thumbnail",
        "--no-write-subs",
        "--no-write-auto-subs",
      ];
      if (!options?.fastInnertube) {
        args.push("--remote-components", "ejs:github", "--js-runtimes", "node");
      }
      args.push(...resolveExtractorArgs(env, options?.clientOverride));
      args.push("--socket-timeout", "6");
      if (!options?.omitCookies) {
        args.push(...resolveCookiesArgs(env));
      }
      if (env.YTDLP_PROXY) {
        args.push("--proxy", env.YTDLP_PROXY);
      }
      args.push(canonicalUrl);
      return args;
    };

    const canUseFastInnertube =
      !env.YTDLP_EXTRACTOR_ARGS && !env.YTDLP_PLAYER_CLIENT;

    const primaryArgs = canUseFastInnertube
      ? buildArgs({ clientOverride: "android_vr,tv_samsung", fastInnertube: true })
      : buildArgs();

    let result;
    try {
      result = await runSpawnedCommand({
        command: ytDlpPath,
        args: primaryArgs,
        timeoutMs: env.YTDLP_FETCH_TIMEOUT_MS,
        signal,
      });
    } catch (err) {
      throw new AppError({
        code: ERROR_CODES.YTDLP_FAILED,
        status: 502,
        message: "Failed to execute yt-dlp binary.",
        cause: err,
      });
    }

    if (result.timedOut) {
      throw new AppError({
        code: ERROR_CODES.TIMEOUT,
        status: 504,
        message: "Fetching video metadata timed out. Please try again.",
      });
    }

    if (result.aborted) {
      throw new AppError({
        code: ERROR_CODES.JOB_CANCELLED,
        status: 499,
        message: "Metadata fetch was cancelled.",
      });
    }

    const parseSuccessfulJson = (res: {
      code: number | null;
      stdout: string;
      stderr: string;
    }): RawYtDlpInfo | null => {
      if (res.code !== 0) return null;
      const trimmed = (res.stdout || "").trim();
      if (!trimmed || trimmed === "null") return null;
      if ((res.stderr || "").includes("Requested format is not available")) return null;
      try {
        const p = JSON.parse(trimmed) as RawYtDlpInfo;
        if (p && typeof p === "object" && p.id && Array.isArray(p.formats) && p.formats.length > 0) {
          return p;
        }
        return null;
      } catch {
        return null;
      }
    };

    const getMaxVideoHeight = (info: RawYtDlpInfo | null): number => {
      if (!info?.formats) return 0;
      let maxH = 0;
      for (const f of info.formats) {
        if (typeof f.height === "number" && f.height > maxH) {
          maxH = f.height;
        }
      }
      return maxH;
    };

    const isSuccessful = (res: { code: number | null; stdout: string; stderr: string }) =>
      parseSuccessfulJson(res) !== null;

    // If fast Innertube only returned low quality (< 720p), check full web extraction for HD/4K formats
    const fastParsed = canUseFastInnertube ? parseSuccessfulJson(result) : null;
    if (fastParsed && getMaxVideoHeight(fastParsed) < 720 && !signal?.aborted) {
      const fullResult = await runSpawnedCommand({
        command: ytDlpPath,
        args: buildArgs(),
        timeoutMs: env.YTDLP_FETCH_TIMEOUT_MS,
        signal,
      });
      const fullParsed = parseSuccessfulJson(fullResult);
      if (
        fullParsed &&
        getMaxVideoHeight(fullParsed) > getMaxVideoHeight(fastParsed)
      ) {
        result = fullResult;
      }
    }

    const RETRYABLE_ERROR_CODES = new Set<string>([
      ERROR_CODES.RATE_LIMITED,
      ERROR_CODES.YTDLP_FAILED,
    ]);

    if (!isSuccessful(result) && !signal?.aborted) {
      const mappedError = mapYtDlpStderrToError(result.stderr || result.stdout);
      const isFormatError = (result.stderr || "").includes("Requested format is not available");
      const hasCookies = resolveCookiesArgs(env).length > 0;

      if (RETRYABLE_ERROR_CODES.has(mappedError.code) || isFormatError) {
        // Fallback to full web/JS-challenge extraction
        if (canUseFastInnertube) {
          const fullResult = await runSpawnedCommand({
            command: ytDlpPath,
            args: buildArgs(),
            timeoutMs: env.YTDLP_FETCH_TIMEOUT_MS,
            signal,
          });
          if (isSuccessful(fullResult)) {
            result = fullResult;
          }
        }

        if (!isSuccessful(result) && hasCookies && !signal?.aborted) {
          const noCookiesResult = await runSpawnedCommand({
            command: ytDlpPath,
            args: buildArgs({ omitCookies: true }),
            timeoutMs: env.YTDLP_FETCH_TIMEOUT_MS,
            signal,
          });
          if (isSuccessful(noCookiesResult)) {
            result = noCookiesResult;
          }
        }

        if (!isSuccessful(result) && !signal?.aborted) {
          const fallbackResult = await runSpawnedCommand({
            command: ytDlpPath,
            args: buildArgs({ clientOverride: "tv_samsung,visionos", omitCookies: true }),
            timeoutMs: env.YTDLP_FETCH_TIMEOUT_MS,
            signal,
          });
          if (isSuccessful(fallbackResult)) {
            result = fallbackResult;
          }
        }
      }
    }

    if (result.code !== 0 || !result.stdout || result.stdout.trim() === "null") {
      throw mapYtDlpStderrToError(result.stderr || result.stdout);
    }

    let parsed: RawYtDlpInfo;
    try {
      parsed = JSON.parse(result.stdout) as RawYtDlpInfo;
    } catch (err) {
      throw new AppError({
        code: ERROR_CODES.YTDLP_FAILED,
        status: 502,
        message: "yt-dlp returned invalid metadata JSON.",
        cause: err,
      });
    }

    if (parsed.is_live === true || parsed.live_status === "is_live") {
      throw new AppError({
        code: ERROR_CODES.LIVE_STREAM,
        status: 422,
        message: "Live streams cannot be downloaded while broadcasting.",
      });
    }

    return parsed;
  },

  async inspectPlaylistFlat(
    canonicalPlaylistUrl: string,
    signal?: AbortSignal,
  ): Promise<RawYtDlpPlaylistInfo> {
    const env = getEnv();
    const ytDlpPath = await ensureYtDlpBinary();

    const buildArgs = (clientOverride?: string) => {
      const args = [
        "-J",
        "--flat-playlist",
        "--no-warnings",
        "--no-check-formats",
        "--skip-download",
        "--cache-dir",
        resolveYtDlpCacheDir(),
        "--remote-components",
        "ejs:github",
        "--js-runtimes",
        "node",
        "--ignore-errors",
        "--no-write-comments",
        "--no-write-thumbnail",
        "--no-write-subs",
        "--no-write-auto-subs",
      ];
      args.push(...resolveExtractorArgs(env, clientOverride));
      args.push("--socket-timeout", "6");
      args.push(...resolveCookiesArgs(env));
      if (env.YTDLP_PROXY) {
        args.push("--proxy", env.YTDLP_PROXY);
      }
      args.push(canonicalPlaylistUrl);
      return args;
    };

    let result;
    try {
      result = await runSpawnedCommand({
        command: ytDlpPath,
        args: buildArgs(),
        timeoutMs: Math.max(30000, env.YTDLP_FETCH_TIMEOUT_MS * 2),
        signal,
      });
    } catch (err) {
      throw new AppError({
        code: ERROR_CODES.YTDLP_FAILED,
        status: 502,
        message: "Failed to execute yt-dlp binary for playlist.",
        cause: err,
      });
    }

    if (result.timedOut) {
      throw new AppError({
        code: ERROR_CODES.TIMEOUT,
        status: 504,
        message: "Fetching playlist metadata timed out. Please try again.",
      });
    }

    if (result.aborted) {
      throw new AppError({
        code: ERROR_CODES.JOB_CANCELLED,
        status: 499,
        message: "Playlist fetch was cancelled.",
      });
    }

    if (result.code !== 0 && !signal?.aborted) {
      const mapped = mapYtDlpStderrToError(result.stderr || result.stdout);
      if (mapped.code === ERROR_CODES.RATE_LIMITED) {
        const fallbackResult = await runSpawnedCommand({
          command: ytDlpPath,
          args: buildArgs("tv_samsung,visionos"),
          timeoutMs: Math.max(30000, env.YTDLP_FETCH_TIMEOUT_MS * 2),
          signal,
        });
        if (fallbackResult.code === 0) {
          result = fallbackResult;
        }
      }
    }

    if (result.code !== 0) {
      const trimmed = (result.stdout || "").trim();
      if (!trimmed || trimmed === "null") {
        throw mapYtDlpStderrToError(result.stderr || result.stdout);
      }
    }

    let parsed: RawYtDlpPlaylistInfo;
    try {
      parsed = JSON.parse(result.stdout) as RawYtDlpPlaylistInfo;
    } catch (err) {
      if (result.code !== 0) {
        throw mapYtDlpStderrToError(result.stderr || result.stdout);
      }
      throw new AppError({
        code: ERROR_CODES.YTDLP_FAILED,
        status: 502,
        message: "yt-dlp returned invalid playlist metadata JSON.",
        cause: err,
      });
    }

    if (!parsed || typeof parsed !== "object") {
      if (result.code !== 0) {
        throw mapYtDlpStderrToError(result.stderr || result.stdout);
      }
      throw new AppError({
        code: ERROR_CODES.PLAYLIST_EMPTY,
        status: 404,
        message:
          "Could not retrieve playlist metadata. The playlist may be empty, private, or unavailable.",
      });
    }

    return parsed;
  },

  async downloadStream(params: {
    canonicalUrl: string;
    formatSelector: string;
    outputPath: string;
    signal?: AbortSignal;
    onProgress?: (sample: DownloadProgressSample) => void;
  }): Promise<void> {
    const env = getEnv();
    const ytDlpPath = await ensureYtDlpBinary();
    const args = [
      "--no-playlist",
      "--newline",
      "--progress",
      "--continue",
      "--no-check-formats",
      "--cache-dir",
      resolveYtDlpCacheDir(),
      "--remote-components",
      "ejs:github",
      "--js-runtimes",
      "node",
      "--no-warnings",
      "--concurrent-fragments",
      String(env.YTDLP_CONCURRENT_FRAGMENTS),
      "--buffer-size",
      env.YTDLP_BUFFER_SIZE,
      "--retries",
      "5",
      "--fragment-retries",
      "5",
      "--no-mtime",
    ];
    args.push(...resolveExtractorArgs(env));

    if (env.YTDLP_HTTP_CHUNK_SIZE && env.YTDLP_HTTP_CHUNK_SIZE !== "none") {
      args.push("--http-chunk-size", env.YTDLP_HTTP_CHUNK_SIZE);
    }

    args.push(...resolveCookiesArgs(env));
    if (env.YTDLP_PROXY) {
      args.push("--proxy", env.YTDLP_PROXY);
    }
    if (env.YTDLP_USE_ARIA2) {
      args.push(
        "--downloader",
        "aria2c",
        "--downloader-args",
        "aria2c:-s 16 -x 16 -k 1M -j 8",
      );
    }

    args.push("-f", params.formatSelector, "-o", params.outputPath, params.canonicalUrl);

    let result;
    try {
      result = await runSpawnedCommand({
        command: ytDlpPath,
        args,
        timeoutMs: env.YTDLP_DOWNLOAD_TIMEOUT_MS,
        stallTimeoutMs: 5 * 60 * 1000,
        signal: params.signal,
        onStdoutLine: (line) => {
          const sample = parseYtDlpProgressLine(line);
          if (sample) params.onProgress?.(sample);
        },
        onStderrLine: (line) => {
          const sample = parseYtDlpProgressLine(line);
          if (sample) params.onProgress?.(sample);
        },
      });
    } catch (err) {
      throw new AppError({
        code: ERROR_CODES.YTDLP_FAILED,
        status: 502,
        message: "Failed to execute yt-dlp for download.",
        cause: err,
      });
    }

    if (result.aborted) {
      throw new AppError({
        code: ERROR_CODES.JOB_CANCELLED,
        status: 499,
        message: "Download was cancelled.",
      });
    }

    if (result.timedOut) {
      throw new AppError({
        code: ERROR_CODES.TIMEOUT,
        status: 504,
        message: "Media download timed out.",
      });
    }

    if (result.code !== 0) {
      throw mapYtDlpStderrToError(result.stderr || result.stdout);
    }
  },

  async probeVersion(): Promise<{ ok: boolean; version?: string; error?: string }> {
    try {
      const ytDlpPath = await ensureYtDlpBinary();
      const result = await runSpawnedCommand({
        command: ytDlpPath,
        args: ["--version"],
        timeoutMs: 5000,
      });
      if (result.code === 0) {
        return { ok: true, version: result.stdout.trim() };
      }
      return {
        ok: false,
        error: result.stderr.trim() || `Exited with code ${result.code}`,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "yt-dlp executable not found",
      };
    }
  },
};
