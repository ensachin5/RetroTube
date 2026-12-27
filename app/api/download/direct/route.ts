import { z } from "zod";
import { getEnv } from "@/lib/env";
import { AppError, ERROR_CODES } from "@/lib/errors";
import { buildSafeOutputFilename } from "@/lib/filename";
import { withApiHandler } from "@/lib/http";
import { getRateLimiter } from "@/lib/rate-limiter";
import { validateAndParseYouTubeUrl } from "@/lib/url.validator";
import { ALLOWED_TARGET_CONTAINERS, downloadService } from "@/services/download.service";

export const maxDuration = 300;

const YOUTUBE_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;
const SAFE_FORMAT_SELECTOR_REGEX = /^[A-Za-z0-9][A-Za-z0-9_+./-]{0,63}$/;

const directDownloadSchema = z.object({
  v: z.string().trim().min(1, "Video ID or URL parameter 'v' is required.").max(2048),
  format: z
    .string()
    .trim()
    .regex(SAFE_FORMAT_SELECTOR_REGEX, "Invalid format selector.")
    .default("best"),
  title: z.string().trim().min(1).max(200).optional(),
  container: z.enum(ALLOWED_TARGET_CONTAINERS).default("mp4"),
});

function resolveValidatedVideoUrl(rawVideoParam: string): {
  canonicalUrl: string;
  youtubeId: string;
} {
  const candidate = YOUTUBE_ID_REGEX.test(rawVideoParam)
    ? `https://www.youtube.com/watch?v=${rawVideoParam}`
    : rawVideoParam;
  const validated = validateAndParseYouTubeUrl(candidate);
  return {
    canonicalUrl: validated.canonicalUrl,
    youtubeId: validated.youtubeId,
  };
}

export const GET = withApiHandler(
  { route: "/api/download/direct" },
  async (request, ctx) => {
    const url = new URL(request.url);
    const parsed = directDownloadSchema.safeParse({
      v: url.searchParams.get("v") ?? url.searchParams.get("url"),
      format: url.searchParams.get("format") ?? undefined,
      title: url.searchParams.get("title") ?? undefined,
      container: url.searchParams.get("container") ?? undefined,
    });

    if (!parsed.success) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        status: 400,
        message: parsed.error.issues[0]?.message ?? "Invalid direct stream parameters.",
      });
    }

    const env = getEnv();
    getRateLimiter().enforce("download", ctx.clientIp, env.RATE_LIMIT_DOWNLOAD_PER_MIN);

    const { v, format, title, container } = parsed.data;
    const { canonicalUrl, youtubeId } = resolveValidatedVideoUrl(v);
    const outputFilename = buildSafeOutputFilename({
      title: title ?? youtubeId,
      qualityTag: null,
      extension: container,
    });

    const prepared = await downloadService.streamDirect({
      canonicalUrl,
      formatSelector: format,
      outputFilename,
      targetContainer: container,
      signal: request.signal,
    });

    return new Response(prepared.body, {
      status: prepared.status,
      headers: {
        ...prepared.headers,
        "X-Request-Id": ctx.requestId,
      },
    });
  },
);
