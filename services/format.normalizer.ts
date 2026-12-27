import type { FormatRow, VideoRow } from "@/db/schema";
export type { FormatRow };
import type { FormatInsertInput } from "@/repositories/formats.repo";

export interface RawYtDlpFormat {
  format_id?: string;
  ext?: string;
  vcodec?: string | null;
  acodec?: string | null;
  width?: number | null;
  height?: number | null;
  resolution?: string | null;
  fps?: number | null;
  tbr?: number | null;
  vbr?: number | null;
  abr?: number | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  dynamic_range?: string | null;
  format_note?: string | null;
  protocol?: string | null;
}

export interface RawYtDlpInfo {
  id: string;
  title?: string;
  channel?: string | null;
  uploader?: string | null;
  duration?: number | null;
  upload_date?: string | null;
  thumbnail?: string | null;
  thumbnails?: Array<{ url?: string; width?: number; height?: number }>;
  is_live?: boolean | null;
  live_status?: string | null;
  formats?: RawYtDlpFormat[];
}

export interface AudioConversionOption {
  id: "mp3-128" | "mp3-192" | "mp3-320" | "m4a" | "opus" | "flac" | "wav";
  targetContainer: "mp3" | "m4a" | "opus" | "flac" | "wav";
  bitrateKbps: number | null;
  label: string;
}

export const AUDIO_CONVERSION_PRESETS: AudioConversionOption[] = [
  { id: "mp3-128", targetContainer: "mp3", bitrateKbps: 128, label: "MP3 128 kbps" },
  { id: "mp3-192", targetContainer: "mp3", bitrateKbps: 192, label: "MP3 192 kbps" },
  { id: "mp3-320", targetContainer: "mp3", bitrateKbps: 320, label: "MP3 320 kbps" },
  { id: "m4a", targetContainer: "m4a", bitrateKbps: 192, label: "M4A (AAC 192 kbps)" },
  { id: "opus", targetContainer: "opus", bitrateKbps: 160, label: "Opus 160 kbps" },
  { id: "flac", targetContainer: "flac", bitrateKbps: null, label: "FLAC (Lossless)" },
  { id: "wav", targetContainer: "wav", bitrateKbps: null, label: "WAV (PCM 16-bit)" },
];

export interface NormalizedVideoData {
  youtubeId: string;
  title: string;
  channel: string;
  durationSec: number;
  uploadDate: string | null;
  thumbnailUrl: string;
}

export interface NormalizedVideoFormatDto {
  id: number;
  formatId: string;
  kind: "video";
  container: string;
  vcodec: string | null;
  acodec: string | null;
  resolution: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  bitrateKbps: number | null;
  filesizeBytes: number | null;
  isHdr: boolean;
  needsAudioMerge: boolean;
  recommendedContainer: "mp4" | "webm" | "mkv";
  formatNote: string | null;
}

export interface NormalizedAudioFormatDto {
  id: number;
  formatId: string;
  kind: "audio";
  container: string;
  vcodec: null;
  acodec: string | null;
  bitrateKbps: number | null;
  filesizeBytes: number | null;
  formatNote: string | null;
}

export interface FetchVideoResponseDto {
  cached: boolean;
  hadPlaylistParam?: boolean;
  video: {
    id: number;
    youtubeId: string;
    title: string;
    channel: string;
    durationSec: number;
    uploadDate: string | null;
    thumbnailUrl: string;
    fetchedAt: number;
  };
  videoFormats: NormalizedVideoFormatDto[];
  audioFormats: NormalizedAudioFormatDto[];
  audioConversions: AudioConversionOption[];
}

function normalizeUploadDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function collectThumbnailCandidates(info: RawYtDlpInfo): string[] {
  const candidates: string[] = [];
  if (info.thumbnail) candidates.push(info.thumbnail);
  if (Array.isArray(info.thumbnails)) {
    for (let i = info.thumbnails.length - 1; i >= 0; i -= 1) {
      const url = info.thumbnails[i]?.url;
      if (url) candidates.push(url);
    }
  }
  return candidates;
}

function toAllowedThumbnailUrl(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    const isAllowedHost =
      parsed.hostname === "i.ytimg.com" || parsed.hostname === "i9.ytimg.com";
    return parsed.protocol === "https:" && isAllowedHost ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function normalizeThumbnailUrl(youtubeId: string, info: RawYtDlpInfo): string {
  for (const candidate of collectThumbnailCandidates(info)) {
    const valid = toAllowedThumbnailUrl(candidate);
    if (valid) return valid;
  }
  return `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`;
}

function toPositiveRounded(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.round(value);
}

function parseDimensions(raw: RawYtDlpFormat): {
  width: number | null;
  height: number | null;
} {
  const width = toPositiveRounded(raw.width);
  const height = toPositiveRounded(raw.height);
  if (width && height) {
    return { width, height };
  }

  if (typeof raw.resolution === "string") {
    const dimMatch = /^(\d+)x(\d+)$/.exec(raw.resolution.trim());
    if (dimMatch) {
      return { width: Number(dimMatch[1]), height: Number(dimMatch[2]) };
    }
  }

  return { width, height };
}

function isHdrFormat(raw: RawYtDlpFormat): boolean {
  if (typeof raw.dynamic_range === "string") {
    const dr = raw.dynamic_range.trim().toUpperCase();
    if (dr !== "" && dr !== "SDR" && dr !== "NONE") {
      return true;
    }
  }
  const vcodec = (raw.vcodec ?? "").toLowerCase();
  return vcodec.startsWith("vp9.2") || vcodec.startsWith("vp09.02");
}

function estimateFilesizeBytes(
  raw: RawYtDlpFormat,
  bitrateKbps: number | null,
  durationSec: number,
): number | null {
  const exactOrApprox =
    toPositiveRounded(raw.filesize) ?? toPositiveRounded(raw.filesize_approx);
  if (exactOrApprox) {
    return exactOrApprox;
  }
  if (bitrateKbps && bitrateKbps > 0 && durationSec > 0) {
    return Math.round((bitrateKbps * 1000 * durationSec) / 8);
  }
  return null;
}

function cleanCodec(codec: string | null | undefined): string | null {
  if (!codec) return null;
  const trimmed = codec.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") {
    return null;
  }
  return trimmed;
}

function normalizeVideoMetadata(
  youtubeId: string,
  info: RawYtDlpInfo,
): { video: NormalizedVideoData; durationSec: number } {
  const durationSec =
    typeof info.duration === "number" && Number.isFinite(info.duration) && info.duration >= 0
      ? Math.round(info.duration)
      : 0;

  return {
    durationSec,
    video: {
      youtubeId,
      title: info.title?.trim() || `YouTube Video (${youtubeId})`,
      channel: info.channel?.trim() || info.uploader?.trim() || "Unknown Channel",
      durationSec,
      uploadDate: normalizeUploadDate(info.upload_date),
      thumbnailUrl: normalizeThumbnailUrl(youtubeId, info),
    },
  };
}

function isSkippableFormat(ext: string, protocol: string, note: string | null): boolean {
  return ext === "mhtml" || protocol === "mhtml" || note?.toLowerCase() === "storyboard";
}

function resolveVideoResolution(
  raw: RawYtDlpFormat,
  kind: "video" | "audio",
  height: number | null,
): string | null {
  if (kind !== "video") return null;
  if (height) return `${height}p`;
  return raw.resolution && raw.resolution !== "audio only" ? raw.resolution : null;
}

function roundPositiveNumber(value: unknown, factor: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.round(value * factor) / factor;
}

function buildNormalizedFormat(
  raw: RawYtDlpFormat,
  formatId: string,
  ext: string,
  note: string | null,
  vcodec: string | null,
  acodec: string | null,
  durationSec: number,
): FormatInsertInput {
  const kind: "video" | "audio" = vcodec ? "video" : "audio";
  const { width, height } = parseDimensions(raw);
  const rawBitrate = kind === "audio" ? (raw.abr ?? raw.tbr) : (raw.tbr ?? raw.vbr);
  const bitrateKbps = roundPositiveNumber(rawBitrate, 10);

  return {
    formatId,
    kind,
    container: ext || (kind === "video" ? "mp4" : "m4a"),
    vcodec,
    acodec,
    resolution: resolveVideoResolution(raw, kind, height),
    width,
    height,
    fps: kind === "video" ? roundPositiveNumber(raw.fps, 100) : null,
    bitrateKbps,
    filesizeBytes: estimateFilesizeBytes(raw, bitrateKbps, durationSec),
    isHdr: kind === "video" ? isHdrFormat(raw) : false,
    formatNote: note,
  };
}

function normalizeSingleFormat(
  raw: RawYtDlpFormat,
  durationSec: number,
): FormatInsertInput | null {
  const formatId = raw.format_id?.trim();
  if (!formatId) return null;

  const ext = (raw.ext ?? "").trim().toLowerCase();
  const protocol = (raw.protocol ?? "").trim().toLowerCase();
  const note = raw.format_note?.trim() ?? null;
  if (isSkippableFormat(ext, protocol, note)) return null;

  const vcodec = cleanCodec(raw.vcodec);
  const acodec = cleanCodec(raw.acodec);
  if (!vcodec && !acodec) return null;

  return buildNormalizedFormat(raw, formatId, ext, note, vcodec, acodec, durationSec);
}

export function normalizeYtDlpMetadata(
  youtubeId: string,
  info: RawYtDlpInfo,
): {
  video: NormalizedVideoData;
  formats: FormatInsertInput[];
} {
  const { video, durationSec } = normalizeVideoMetadata(youtubeId, info);
  const deduped = new Map<string, FormatInsertInput>();
  const rawFormats = Array.isArray(info.formats) ? info.formats : [];

  for (const raw of rawFormats) {
    const normalized = normalizeSingleFormat(raw, durationSec);
    if (!normalized) continue;

    const existing = deduped.get(normalized.formatId);
    if (!existing || (!existing.filesizeBytes && normalized.filesizeBytes)) {
      deduped.set(normalized.formatId, normalized);
    }
  }

  return {
    video,
    formats: Array.from(deduped.values()),
  };
}

function getRecommendedVideoContainer(format: FormatRow): "mp4" | "webm" | "mkv" {
  if (format.container === "webm") return "webm";
  if (format.container === "mkv") return "mkv";
  return "mp4";
}

export function formatRowsToPresentation(
  video: VideoRow,
  rows: FormatRow[],
  options: { cached: boolean; hadPlaylistParam?: boolean },
): FetchVideoResponseDto {
  const videoFormats: NormalizedVideoFormatDto[] = rows
    .filter((row) => row.kind === "video")
    .sort((a, b) => {
      const heightDiff = (b.height ?? 0) - (a.height ?? 0);
      if (heightDiff !== 0) return heightDiff;

      const fpsDiff = (b.fps ?? 0) - (a.fps ?? 0);
      if (fpsDiff !== 0) return fpsDiff;

      const hdrDiff = Number(b.isHdr) - Number(a.isHdr);
      if (hdrDiff !== 0) return hdrDiff;

      const mp4Diff = Number(b.container === "mp4") - Number(a.container === "mp4");
      if (mp4Diff !== 0) return mp4Diff;

      const bitrateDiff = (b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0);
      if (bitrateDiff !== 0) return bitrateDiff;

      return (b.filesizeBytes ?? 0) - (a.filesizeBytes ?? 0);
    })
    .map((row) => ({
      id: row.id,
      formatId: row.formatId,
      kind: "video" as const,
      container: row.container,
      vcodec: row.vcodec,
      acodec: row.acodec,
      resolution: row.resolution,
      width: row.width,
      height: row.height,
      fps: row.fps,
      bitrateKbps: row.bitrateKbps,
      filesizeBytes: row.filesizeBytes,
      isHdr: row.isHdr,
      needsAudioMerge: row.acodec === null,
      recommendedContainer: getRecommendedVideoContainer(row),
      formatNote: row.formatNote,
    }));

  const audioFormats: NormalizedAudioFormatDto[] = rows
    .filter((row) => row.kind === "audio")
    .sort((a, b) => {
      const bitrateDiff = (b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0);
      if (bitrateDiff !== 0) return bitrateDiff;

      const sizeDiff = (b.filesizeBytes ?? 0) - (a.filesizeBytes ?? 0);
      if (sizeDiff !== 0) return sizeDiff;

      return a.container.localeCompare(b.container);
    })
    .map((row) => ({
      id: row.id,
      formatId: row.formatId,
      kind: "audio" as const,
      container: row.container,
      vcodec: null,
      acodec: row.acodec,
      bitrateKbps: row.bitrateKbps,
      filesizeBytes: row.filesizeBytes,
      formatNote: row.formatNote,
    }));

  return {
    cached: options.cached,
    ...(options.hadPlaylistParam ? { hadPlaylistParam: true } : {}),
    video: {
      id: video.id,
      youtubeId: video.youtubeId,
      title: video.title,
      channel: video.channel,
      durationSec: video.durationSec,
      uploadDate: video.uploadDate ?? null,
      thumbnailUrl: video.thumbnailUrl,
      fetchedAt: video.fetchedAt,
    },
    videoFormats,
    audioFormats,
    audioConversions: audioFormats.length > 0 ? AUDIO_CONVERSION_PRESETS : [],
  };
}

export interface MatchedPresetResult {
  format: FormatRow | null;
  targetContainer: string;
  targetBitrateKbps?: number | null;
  needsMerge: boolean;
  actualQuality: string;
}

interface AudioPresetSpec {
  targetContainer: string;
  targetBitrateKbps: number | null;
  actualQuality: string;
}

const AUDIO_PRESET_SPECS: Record<string, AudioPresetSpec> = {
  mp3_320: { targetContainer: "mp3", targetBitrateKbps: 320, actualQuality: "MP3 320 kbps" },
  "mp3-320": { targetContainer: "mp3", targetBitrateKbps: 320, actualQuality: "MP3 320 kbps" },
  mp3_192: { targetContainer: "mp3", targetBitrateKbps: 192, actualQuality: "MP3 192 kbps" },
  "mp3-192": { targetContainer: "mp3", targetBitrateKbps: 192, actualQuality: "MP3 192 kbps" },
  mp3_128: { targetContainer: "mp3", targetBitrateKbps: 128, actualQuality: "MP3 128 kbps" },
  "mp3-128": { targetContainer: "mp3", targetBitrateKbps: 128, actualQuality: "MP3 128 kbps" },
  m4a: { targetContainer: "m4a", targetBitrateKbps: 192, actualQuality: "M4A (AAC)" },
  opus: { targetContainer: "opus", targetBitrateKbps: 160, actualQuality: "Opus" },
  flac: { targetContainer: "flac", targetBitrateKbps: null, actualQuality: "FLAC (Lossless)" },
  wav: { targetContainer: "wav", targetBitrateKbps: null, actualQuality: "WAV" },
};

const VIDEO_PRESET_HEIGHTS: Record<string, number> = {
  "1080p": 1080,
  "720p": 720,
  "480p": 480,
};

function matchAudioPreset(
  formats: FormatRow[],
  preset: string,
  preferredContainer?: string,
): MatchedPresetResult {
  const bestAudio =
    formats
      .filter((f) => f.kind === "audio")
      .sort((a, b) => (b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0))[0] ?? null;

  const spec = AUDIO_PRESET_SPECS[preset];
  if (spec) {
    return { format: bestAudio, needsMerge: true, ...spec };
  }

  const roundedBitrate = bestAudio?.bitrateKbps ? Math.round(bestAudio.bitrateKbps) : null;
  const fallbackLabel = roundedBitrate
    ? `${roundedBitrate}k`
    : bestAudio?.container || "audio";

  return {
    format: bestAudio,
    targetContainer: preferredContainer || bestAudio?.container || "m4a",
    targetBitrateKbps: roundedBitrate,
    needsMerge: false,
    actualQuality: `Best Audio (${fallbackLabel})`,
  };
}

function findClosestVideoFormat(
  videoFormats: FormatRow[],
  targetHeight: number,
): FormatRow | null {
  const exact = videoFormats.find((f) => f.height === targetHeight);
  if (exact) return exact;

  const lower = videoFormats.find((f) => f.height !== null && f.height < targetHeight);
  if (lower) return lower;

  return videoFormats[videoFormats.length - 1] ?? videoFormats[0] ?? null;
}

function selectVideoFormatForPreset(
  videoFormats: FormatRow[],
  preset: string,
): FormatRow | null {
  const targetHeight = VIDEO_PRESET_HEIGHTS[preset] ?? null;
  if (targetHeight === null || preset === "best_video" || preset === "best") {
    return videoFormats[0] ?? null;
  }
  return findClosestVideoFormat(videoFormats, targetHeight);
}

function matchVideoPreset(
  formats: FormatRow[],
  preset: string,
  preferredContainer?: string,
): MatchedPresetResult {
  const videoFormats = formats
    .filter((f) => f.kind === "video")
    .sort(
      (a, b) =>
        (b.height ?? 0) - (a.height ?? 0) || (b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0),
    );

  const selected = selectVideoFormatForPreset(videoFormats, preset);
  if (!selected) {
    return {
      format: null,
      targetContainer: preferredContainer || "mp4",
      needsMerge: false,
      actualQuality: "Unknown",
    };
  }

  const defaultContainer = selected.container === "webm" ? "webm" : "mp4";
  const actualQuality =
    selected.resolution || (selected.height ? `${selected.height}p` : "video");

  return {
    format: selected,
    targetContainer: preferredContainer || defaultContainer,
    needsMerge: selected.acodec === null,
    actualQuality,
  };
}

export function matchFormatForPreset(
  formats: FormatRow[],
  preset: string,
  kind: "video" | "audio",
  preferredContainer?: string,
): MatchedPresetResult {
  if (kind === "audio") {
    return matchAudioPreset(formats, preset, preferredContainer);
  }
  return matchVideoPreset(formats, preset, preferredContainer);
}
