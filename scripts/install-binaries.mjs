#!/usr/bin/env node

/**
 * RetroTube - Serverless Binary Provisioning Script
 * Automatically provisions yt-dlp and ffmpeg for Vercel/serverless environments.
 */

import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";

const BIN_DIR = path.resolve(process.cwd(), "bin");
const archSuffix = process.arch === "arm64" ? "_aarch64" : "";
// Must use standalone Linux binary (yt-dlp_linux) with bundled Python runtime for serverless
const YTDLP_LINUX_URL =
  `https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux${archSuffix}`;
// Pre-compiled static Linux x86_64 ffmpeg
const FFMPEG_LINUX_GZ_URL =
  "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64.gz";

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return downloadFile(res.headers.location, destPath).then(resolve).catch(reject);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`Download failed with status ${res.statusCode} for ${url}`));
        }
        const fileStream = fs.createWriteStream(destPath);
        res.pipe(fileStream);
        fileStream.on("finish", () => {
          fileStream.close();
          resolve();
        });
      })
      .on("error", reject);
  });
}

function downloadAndDecompressGz(url, destPath) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return downloadAndDecompressGz(res.headers.location, destPath).then(resolve).catch(reject);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`Download failed with status ${res.statusCode} for ${url}`));
        }
        const gunzip = zlib.createGunzip();
        const fileStream = fs.createWriteStream(destPath);
        res.pipe(gunzip).pipe(fileStream);
        fileStream.on("finish", () => {
          fileStream.close();
          resolve();
        });
        gunzip.on("error", reject);
      })
      .on("error", reject);
  });
}

async function provisionBinary({
  name,
  destPath,
  needsDownload,
  downloadUrl,
  downloadFn,
  isRemoteRuntime,
  optional = false,
}) {
  if (!needsDownload) {
    console.log(`✅ [RetroTube] ${name} binary already present in ./bin`);
    return;
  }

  if (!isRemoteRuntime) {
    try {
      const localPath = execFileSync("which", [name], { encoding: "utf8" }).trim();
      console.log(`ℹ️ [RetroTube] Using local system ${name} at: ${localPath}`);
    } catch {
      console.warn(
        `⚠️ [RetroTube] ${name} not found in system PATH. Please ensure it is installed locally.`,
      );
    }
    return;
  }

  console.log(`[RetroTube] Downloading ${name} from ${downloadUrl}...`);
  try {
    await downloadFn(downloadUrl, destPath);
    fs.chmodSync(destPath, 0o755);
    console.log(`✅ [RetroTube] ${name} binary downloaded and marked executable.`);
  } catch (err) {
    if (!optional) throw err;
    console.warn(`⚠️ [RetroTube] Could not download ${name}:`, err.message);
  }
}

function verifyYtDlpVersion(ytdlpDest) {
  if (!fs.existsSync(ytdlpDest)) return;
  try {
    const ver = execFileSync(ytdlpDest, ["--version"], { encoding: "utf8" }).trim();
    console.log(`🎉 [RetroTube] Verified ./bin/yt-dlp version: ${ver}`);
  } catch {
    // May fail if cross-compiling on different arch during local test
  }
}

async function main() {
  console.log("⚡ [RetroTube] Checking serverless binary requirements...");
  fs.mkdirSync(BIN_DIR, { recursive: true });

  const isLinux = process.platform === "linux";
  const isVercel = process.env.VERCEL === "1" || Boolean(process.env.VERCEL_ENV);
  const isRemoteRuntime = isLinux || isVercel;

  console.log(`[RetroTube] Platform: ${process.platform} (${process.arch}), Vercel: ${isVercel}`);

  const ytdlpDest = path.join(BIN_DIR, "yt-dlp");
  const ytdlpStat = fs.existsSync(ytdlpDest) ? fs.statSync(ytdlpDest) : null;
  // PyInstaller yt-dlp_linux standalone binary is ~41MB; the zipapp without python is only ~3MB
  const needsYtDlpDownload = !ytdlpStat || (isLinux && ytdlpStat.size < 20 * 1024 * 1024);

  await provisionBinary({
    name: "yt-dlp",
    destPath: ytdlpDest,
    needsDownload: needsYtDlpDownload,
    downloadUrl: YTDLP_LINUX_URL,
    downloadFn: downloadFile,
    isRemoteRuntime,
  });

  const ffmpegDest = path.join(BIN_DIR, "ffmpeg");
  await provisionBinary({
    name: "ffmpeg",
    destPath: ffmpegDest,
    needsDownload: !fs.existsSync(ffmpegDest),
    downloadUrl: FFMPEG_LINUX_GZ_URL,
    downloadFn: downloadAndDecompressGz,
    isRemoteRuntime,
    optional: true,
  });

  verifyYtDlpVersion(ytdlpDest);
  console.log("🚀 [RetroTube] Binary setup complete.");
}

main().catch((err) => {
  console.error("❌ [RetroTube] Binary provisioning error:", err);
  // Do not fail the build if offline; runtime fallback in lib/binaries.ts handles it
  process.exit(0);
});
