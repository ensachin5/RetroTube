import type { RawYtDlpFormat, RawYtDlpInfo } from "./format.normalizer";

interface InnertubeFormat {
  itag?: number;
  url?: string;
  mimeType?: string;
  bitrate?: number;
  width?: number;
  height?: number;
  fps?: number;
  contentLength?: string;
  quality?: string;
  qualityLabel?: string;
  audioQuality?: string;
  colorInfo?: {
    transferCharacteristics?: string;
  };
}

interface InnertubePlayerResponse {
  playabilityStatus?: {
    status?: string;
  };
  videoDetails?: {
    videoId?: string;
    title?: string;
    author?: string;
    lengthSeconds?: string;
    isLive?: boolean;
    thumbnail?: {
      thumbnails?: Array<{ url?: string; width?: number; height?: number }>;
    };
  };
  streamingData?: {
    formats?: InnertubeFormat[];
    adaptiveFormats?: InnertubeFormat[];
  };
}

const INNERTUBE_PLAYER_URL =
  "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";

const ANDROID_VR_CONTEXT = {
  client: {
    clientName: "ANDROID_VR",
    clientVersion: "1.60.19",
    deviceMake: "Oculus",
    deviceModel: "Quest 3",
    osName: "Android",
    osVersion: "12L",
    hl: "en",
    gl: "US",
  },
};

function parseVideoIdFromCanonical(canonicalUrl: string): string | null {
  try {
    const parsed = new URL(canonicalUrl);
    return parsed.searchParams.get("v");
  } catch {
    return null;
  }
}

function parseMimeAndCodecs(mimeType: string): {
  ext: string;
  vcodec: string | null;
  acodec: string | null;
} {
  const [typePart = "", paramsPart = ""] = mimeType.split(";");
  const isAudio = typePart.trim().startsWith("audio/");
  const ext = typePart.includes("webm") ? "webm" : isAudio ? "m4a" : "mp4";

  const codecsMatch = /codecs="([^"]+)"/i.exec(paramsPart);
  const codecs = codecsMatch?.[1]?.split(",").map((c) => c.trim()).filter(Boolean) ?? [];

  if (isAudio) {
    return { ext, vcodec: null, acodec: codecs[0] ?? null };
  }
  if (codecs.length >= 2) {
    return { ext, vcodec: codecs[0] ?? null, acodec: codecs[1] ?? null };
  }
  return { ext, vcodec: codecs[0] ?? null, acodec: null };
}

function mapInnertubeFormat(fmt: InnertubeFormat): RawYtDlpFormat | null {
  if (!fmt.itag || !fmt.url || !fmt.mimeType) return null;

  const { ext, vcodec, acodec } = parseMimeAndCodecs(fmt.mimeType);
  if (!vcodec && !acodec) return null;

  const filesize = fmt.contentLength ? Number(fmt.contentLength) : null;
  const tbr = fmt.bitrate ? Math.round((fmt.bitrate / 1000) * 10) / 10 : null;
  const isHdr =
    fmt.colorInfo?.transferCharacteristics === "TRANSFER_CHARACTERISTICS_PQ" ||
    fmt.colorInfo?.transferCharacteristics === "TRANSFER_CHARACTERISTICS_HLG";

  return {
    format_id: String(fmt.itag),
    ext,
    vcodec,
    acodec,
    width: fmt.width ?? null,
    height: fmt.height ?? null,
    fps: fmt.fps ?? null,
    tbr,
    abr: !vcodec ? tbr : null,
    vbr: vcodec ? tbr : null,
    filesize: filesize && Number.isFinite(filesize) ? filesize : null,
    dynamic_range: isHdr ? "HDR" : "SDR",
    format_note: fmt.qualityLabel ?? fmt.quality ?? null,
    protocol: "https",
  };
}

function createInnertubeSignal(externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(3500);
  return externalSignal
    ? AbortSignal.any([externalSignal, timeoutSignal])
    : timeoutSignal;
}

export async function fetchInnertubeVideoFast(
  canonicalUrl: string,
  signal?: AbortSignal,
): Promise<RawYtDlpInfo | null> {
  const videoId = parseVideoIdFromCanonical(canonicalUrl);
  if (!videoId) return null;

  try {
    const response = await fetch(INNERTUBE_PLAYER_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent":
          "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
      },
      body: JSON.stringify({
        context: ANDROID_VR_CONTEXT,
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
      signal: createInnertubeSignal(signal),
    });

    if (!response.ok) return null;
    const data = (await response.json()) as InnertubePlayerResponse;
    if (data.playabilityStatus?.status !== "OK" || !data.videoDetails?.videoId) {
      return null;
    }

    const rawList = [
      ...(data.streamingData?.formats ?? []),
      ...(data.streamingData?.adaptiveFormats ?? []),
    ];
    const formats = rawList
      .map(mapInnertubeFormat)
      .filter((f): f is RawYtDlpFormat => f !== null);

    if (formats.length === 0) return null;

    return {
      id: data.videoDetails.videoId,
      title: data.videoDetails.title,
      channel: data.videoDetails.author ?? null,
      duration: Number(data.videoDetails.lengthSeconds) || 0,
      thumbnails: data.videoDetails.thumbnail?.thumbnails ?? [],
      is_live: Boolean(data.videoDetails.isLive),
      live_status: data.videoDetails.isLive ? "is_live" : "not_live",
      formats,
    };
  } catch {
    return null;
  }
}
