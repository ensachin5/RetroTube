const ALLOWED_YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

const YOUTUBE_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;
const HAS_SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export type ClientUrlValidationResult =
  | {
      ok: true;
      youtubeId: string;
      playlistId?: string;
      isPlaylist?: boolean;
      canonicalUrl: string;
      hadPlaylistParam: boolean;
    }
  | {
      ok: false;
      code: "INVALID_URL" | "PLAYLIST_NOT_SUPPORTED";
      message: string;
    };

const VIDEO_PATH_PREFIXES = new Set(["shorts", "live", "embed", "v"]);

function invalidClientUrl(
  message: string,
  code: "INVALID_URL" | "PLAYLIST_NOT_SUPPORTED" = "INVALID_URL",
): ClientUrlValidationResult {
  return { ok: false, code, message };
}

function buildCandidateUrl(trimmed: string): string | ClientUrlValidationResult {
  if (HAS_SCHEME_REGEX.test(trimmed)) {
    return trimmed;
  }
  const firstSlash = trimmed.indexOf("/");
  const hostPart = (
    firstSlash === -1 ? trimmed : trimmed.slice(0, firstSlash)
  ).toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(hostPart)) {
    return invalidClientUrl(
      "Only YouTube links are supported (youtube.com, youtu.be, Shorts, or music.youtube.com).",
    );
  }
  return `https://${trimmed}`;
}

function isStandardOrEmptyPort(parsed: URL): boolean {
  if (parsed.port === "") return true;
  if (parsed.protocol === "https:" && parsed.port === "443") return true;
  return parsed.protocol === "http:" && parsed.port === "80";
}

function validateParsedUrlSecurity(parsed: URL): ClientUrlValidationResult | null {
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return invalidClientUrl("Only HTTP and HTTPS YouTube links are allowed.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return invalidClientUrl("URLs with embedded credentials are not allowed.");
  }
  if (!isStandardOrEmptyPort(parsed)) {
    return invalidClientUrl("Non-standard ports are not allowed in YouTube URLs.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) {
    return invalidClientUrl(
      "Unsupported domain. Use youtube.com, youtu.be, m.youtube.com, or music.youtube.com.",
    );
  }
  return null;
}

function isShortYouTubeHost(host: string): boolean {
  return host === "youtu.be" || host === "www.youtu.be";
}

function isWatchQueryPath(pathname: string, segmentCount: number): boolean {
  return pathname === "/watch" || pathname === "/watch/" || segmentCount === 0;
}

function extractClientVideoId(parsed: URL, host: string): string | null {
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  let candidate: string | null = null;

  if (isShortYouTubeHost(host)) {
    candidate = segments[0] ?? null;
  } else if (isWatchQueryPath(parsed.pathname, segments.length)) {
    candidate = parsed.searchParams.get("v");
  } else if (VIDEO_PATH_PREFIXES.has(segments[0] ?? "")) {
    candidate = segments[1] ?? null;
  }

  return candidate && YOUTUBE_ID_REGEX.test(candidate) ? candidate : null;
}

function isClientPlaylistPath(pathname: string): boolean {
  return (
    pathname === "/playlist" ||
    pathname.startsWith("/playlist/") ||
    pathname === "/watch_videos"
  );
}

function parseClientInputUrl(rawInput: string): URL | ClientUrlValidationResult {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 2048) {
    return invalidClientUrl("Paste a YouTube video URL to get started.");
  }

  const candidateOrError = buildCandidateUrl(trimmed);
  if (typeof candidateOrError !== "string") {
    return candidateOrError;
  }

  try {
    const parsed = new URL(candidateOrError);
    return validateParsedUrlSecurity(parsed) ?? parsed;
  } catch {
    return invalidClientUrl("That link does not look like a valid URL.");
  }
}

export function validateYouTubeUrlClient(rawInput: string): ClientUrlValidationResult {
  const parsedOrError = parseClientInputUrl(rawInput);
  if (!(parsedOrError instanceof URL)) {
    return parsedOrError;
  }

  const host = parsedOrError.hostname.toLowerCase();
  const videoId = extractClientVideoId(parsedOrError, host);
  const listId = parsedOrError.searchParams.get("list")?.trim() || undefined;
  const canonicalHost =
    host === "music.youtube.com" ? "music.youtube.com" : "www.youtube.com";
  const shouldTreatAsPlaylist =
    Boolean(listId) && (isClientPlaylistPath(parsedOrError.pathname) || !videoId);

  if (shouldTreatAsPlaylist && listId) {
    return {
      ok: true,
      youtubeId: "",
      playlistId: listId,
      isPlaylist: true,
      canonicalUrl: `https://${canonicalHost}/playlist?list=${listId}`,
      hadPlaylistParam: true,
    };
  }

  if (!videoId) {
    return invalidClientUrl(
      "Could not find a valid YouTube video ID or playlist ID in that URL.",
    );
  }

  return {
    ok: true,
    youtubeId: videoId,
    playlistId: listId,
    isPlaylist: false,
    canonicalUrl: `https://${canonicalHost}/watch?v=${videoId}`,
    hadPlaylistParam: Boolean(listId),
  };
}

export function extractShareUrlParam(url?: string, text?: string): string {
  const candidates = [url, text];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const match = /https?:\/\/[^\s<>"']+/i.exec(candidate.trim());
    if (match) {
      return match[0].replace(/[),.;!?]+$/, "");
    }
    if (candidate.trim().length > 0) return candidate.trim();
  }
  return "";
}
