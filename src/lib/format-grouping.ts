import type {
  NormalizedAudioFormatDto,
  NormalizedVideoFormatDto,
} from "@/services/format.normalizer";

export interface VideoResolutionGroup {
  key: string;
  label: string;
  heightScore: number;
  formats: NormalizedVideoFormatDto[];
}

export interface AudioCodecGroup {
  key: string;
  label: string;
  formats: NormalizedAudioFormatDto[];
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return "Est. —";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const decimals = idx >= 2 ? 1 : 0;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

export function formatUploadDate(isoDate: string | null | undefined): string {
  if (!isoDate) return "Unknown date";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

const CODEC_NAME_RULES: ReadonlyArray<{
  match: string;
  mode: "prefix" | "includes";
  label: string;
}> = [
  { match: "av01", mode: "prefix", label: "AV1" },
  { match: "vp9", mode: "prefix", label: "VP9" },
  { match: "vp09", mode: "prefix", label: "VP9" },
  { match: "vp8", mode: "prefix", label: "VP8" },
  { match: "avc1", mode: "prefix", label: "H.264" },
  { match: "h264", mode: "includes", label: "H.264" },
  { match: "hev1", mode: "prefix", label: "HEVC" },
  { match: "hvc1", mode: "prefix", label: "HEVC" },
  { match: "mp4a", mode: "prefix", label: "AAC" },
  { match: "opus", mode: "includes", label: "Opus" },
  { match: "vorbis", mode: "includes", label: "Vorbis" },
];

export function shortCodecName(codec: string | null | undefined): string {
  if (!codec) return "—";
  const lower = codec.toLowerCase();
  const matched = CODEC_NAME_RULES.find((rule) =>
    rule.mode === "prefix" ? lower.startsWith(rule.match) : lower.includes(rule.match),
  );
  if (matched) return matched.label;
  const dot = codec.indexOf(".");
  return (dot === -1 ? codec : codec.slice(0, dot)).toUpperCase();
}

const RESOLUTION_TIERS: ReadonlyArray<{
  minHeight: number;
  key: string;
  label: string;
}> = [
  { minHeight: 4320, key: "4320p", label: "4320p · 8K Ultra HD" },
  { minHeight: 2160, key: "2160p", label: "2160p · 4K UHD" },
  { minHeight: 1440, key: "1440p", label: "1440p · QHD" },
  { minHeight: 1080, key: "1080p", label: "1080p · Full HD" },
  { minHeight: 720, key: "720p", label: "720p · HD" },
  { minHeight: 480, key: "480p", label: "480p · SD" },
  { minHeight: 360, key: "360p", label: "360p" },
  { minHeight: 240, key: "240p", label: "240p" },
];

function resolutionGroupMeta(format: NormalizedVideoFormatDto): {
  key: string;
  label: string;
  heightScore: number;
} {
  const height = format.height ?? 0;
  const tier = RESOLUTION_TIERS.find((entry) => height >= entry.minHeight);
  if (tier) {
    return { key: tier.key, label: tier.label, heightScore: tier.minHeight };
  }
  if (height > 0) {
    return { key: `${height}p`, label: `${height}p`, heightScore: height };
  }
  const fallback = format.resolution ?? "Other";
  return { key: fallback, label: fallback, heightScore: 0 };
}

export function groupVideoFormatsByResolution(formats: NormalizedVideoFormatDto[]): {
  groups: VideoResolutionGroup[];
  bestFormatId: number | null;
} {
  if (formats.length === 0) {
    return { groups: [], bestFormatId: null };
  }

  const groupMap = new Map<string, VideoResolutionGroup>();
  for (const format of formats) {
    const meta = resolutionGroupMeta(format);
    const existing = groupMap.get(meta.key);
    if (existing) {
      existing.formats.push(format);
    } else {
      groupMap.set(meta.key, {
        key: meta.key,
        label: meta.label,
        heightScore: meta.heightScore,
        formats: [format],
      });
    }
  }

  const groups = Array.from(groupMap.values()).sort(
    (a, b) => b.heightScore - a.heightScore,
  );

  // Best quality = first format of the highest resolution group (already sorted best-first by normalizer)
  const bestFormatId = groups[0]?.formats[0]?.id ?? null;

  return { groups, bestFormatId };
}

export function groupAudioFormatsByCodec(formats: NormalizedAudioFormatDto[]): {
  groups: AudioCodecGroup[];
  bestFormatId: number | null;
} {
  if (formats.length === 0) {
    return { groups: [], bestFormatId: null };
  }

  const groupMap = new Map<string, AudioCodecGroup>();
  for (const format of formats) {
    const codec = shortCodecName(format.acodec);
    const key = `${codec}-${format.container.toUpperCase()}`;
    const label = `${codec} (${format.container.toUpperCase()})`;
    const existing = groupMap.get(key);
    if (existing) {
      existing.formats.push(format);
    } else {
      groupMap.set(key, {
        key,
        label,
        formats: [format],
      });
    }
  }

  // Sort groups by highest bitrate available in each group
  const groups = Array.from(groupMap.values()).sort((a, b) => {
    const aMax = Math.max(...a.formats.map((f) => f.bitrateKbps ?? 0));
    const bMax = Math.max(...b.formats.map((f) => f.bitrateKbps ?? 0));
    return bMax - aMax;
  });

  // Highest bitrate stream overall
  const sortedAll = [...formats].sort(
    (a, b) => (b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0),
  );
  const bestFormatId = sortedAll[0]?.id ?? null;

  return { groups, bestFormatId };
}

export interface FriendlyErrorCopy {
  title: string;
  message: string;
  retryable: boolean;
}

const ERROR_COPY_MAP: Record<string, FriendlyErrorCopy> = {
  INVALID_URL: {
    title: "Invalid YouTube Link",
    message:
      "Please paste a valid YouTube link from youtube.com, youtu.be, Shorts, or music.youtube.com.",
    retryable: false,
  },
  PLAYLIST_NOT_SUPPORTED: {
    title: "Playlist URL Detected",
    message:
      "Playlist URLs are not supported for single-video fetch. Switch to playlist mode.",
    retryable: false,
  },
  PLAYLIST_EMPTY: {
    title: "Playlist Empty",
    message: "This playlist does not contain any videos to download.",
    retryable: false,
  },
  PLAYLIST_TOO_LARGE: {
    title: "Playlist Limit Exceeded",
    message:
      "This playlist exceeds the maximum item cap. Use the 'first N' option to load.",
    retryable: false,
  },
  ITEM_UNAVAILABLE: {
    title: "Track Unavailable",
    message: "This video is private, removed, or region-restricted and was skipped.",
    retryable: false,
  },
  INSUFFICIENT_DISK: {
    title: "Low Disk Space",
    message:
      "The server does not have sufficient temporary storage. Clean disk space to proceed.",
    retryable: true,
  },
  FILE_TOO_LARGE: {
    title: "File Limit Exceeded",
    message: "The file exceeds the server's maximum allowed size limit.",
    retryable: false,
  },
  PRIVATE_VIDEO: {
    title: "Private Tape",
    message: "This video is private and cannot be read without creator access.",
    retryable: false,
  },
  AGE_RESTRICTED: {
    title: "Age-Restricted Video",
    message: "YouTube requires an authenticated session to access age-restricted videos.",
    retryable: false,
  },
  GEO_BLOCKED: {
    title: "Region Restricted",
    message: "This video is blocked in the server's region.",
    retryable: false,
  },
  LIVE_STREAM: {
    title: "Live Broadcast Active",
    message:
      "Active live streams and upcoming premieres cannot be downloaded until they finish.",
    retryable: false,
  },
  VIDEO_UNAVAILABLE: {
    title: "Tape Unavailable",
    message: "This video has been removed or is no longer available on YouTube.",
    retryable: false,
  },
  VIDEO_TOO_LONG: {
    title: "Duration Limit Exceeded",
    message: "This video exceeds the server's maximum configured length limit.",
    retryable: false,
  },
  RATE_LIMITED: {
    title: "Signal Throttled",
    message: "Too many requests right now. Wait a short moment and try fetching again.",
    retryable: true,
  },
  QUEUE_FULL: {
    title: "Tape Deck Busy",
    message:
      "Too many concurrent jobs are queued right now. Wait for one to finish and retry.",
    retryable: true,
  },
  TIMEOUT: {
    title: "Signal Timed Out",
    message: "The extractor took too long to respond. Retry the request.",
    retryable: true,
  },
  YTDLP_FAILED: {
    title: "Extractor Failure",
    message: "yt-dlp could not read or download this video.",
    retryable: true,
  },
  FFMPEG_FAILED: {
    title: "Mux / Encode Error",
    message: "ffmpeg failed while splicing or converting the media streams.",
    retryable: true,
  },
  SERVER_RESTART: {
    title: "Deck Restarted",
    message: "The server restarted while this job was active. Please retry.",
    retryable: true,
  },
  FILE_EXPIRED: {
    title: "Tape Expired",
    message:
      "The temporary file has expired from storage. Re-download to fetch it again.",
    retryable: true,
  },
  JOB_CANCELLED: {
    title: "Download Cancelled",
    message: "The tape job was ejected before completion.",
    retryable: true,
  },
};

export function getFriendlyErrorCopy(
  code?: string | null,
  serverMessage?: string | null,
): FriendlyErrorCopy {
  const normalizedCode = (code ?? "INTERNAL_ERROR").toUpperCase();
  const mapped = ERROR_COPY_MAP[normalizedCode];
  if (mapped) {
    return {
      title: mapped.title,
      message: serverMessage?.trim() || mapped.message,
      retryable: mapped.retryable,
    };
  }
  return {
    title: "Unexpected Signal Error",
    message:
      serverMessage?.trim() || "Something went wrong on the server. Please try again.",
    retryable: true,
  };
}
