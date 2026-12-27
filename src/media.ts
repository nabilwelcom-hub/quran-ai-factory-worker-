import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

const PORT = Number(Bun.env.PORT || 8080);
const FFMPEG = Bun.env.FFMPEG_PATH || (await import("ffmpeg-static")).default;
if (!FFMPEG) throw new Error("FFmpeg binary is unavailable");
const KEY = Bun.env.ORCHESTRATOR_API_KEY || "";
const PUBLIC_DOMAIN = (Bun.env.RAILWAY_PUBLIC_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
const OUT = Bun.env.MEDIA_OUTPUT_DIR || "/tmp/qaf-media";
await mkdir(OUT, { recursive: true });

function safeHttps(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(field + " is required");
  const u = new URL(value);
  if (u.protocol !== "https:") throw new Error(field + " must use HTTPS");
  if (u.username || u.password) throw new Error(field + " cannot contain credentials");
  return u.toString();
}

async function download(url: string, path: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000), redirect: "error" });
  if (!response.ok || !response.body) throw new Error("Media download failed: HTTP " + response.status);
  const length = Number(response.headers.get("content-length") || 0);
  if (length > 250 * 1024 * 1024) throw new Error("Input file exceeds 250 MB");
  await Bun.write(path, response);
  const info = await stat(path);
  if (!info.size || info.size > 250 * 1024 * 1024) throw new Error("Downloaded media is empty or exceeds 250 MB");
}

async function render(body: any) {
  const audioUrl = safeHttps(body.audio_url || body.plan?.audio_url || body.plan?.audio?.url, "audio_url");
  const backgroundUrl = body.background_url || body.plan?.background_url || body.plan?.background?.url;
  const id = randomUUID();
  const audioPath = join(OUT, id + ".audio");
  const imagePath = join(OUT, id + ".image");
  const outputPath = join(OUT, id + ".mp4");
  await download(audioUrl, audioPath);
  let inputArgs: string[];
  if (backgroundUrl) {
    await download(safeHttps(backgroundUrl, "background_url"), imagePath);
    inputArgs = ["-loop", "1", "-framerate", "30", "-i", imagePath, "-i", audioPath];
  } else {
    inputArgs = ["-f", "lavfi", "-i", "color=c=0x101827:s=1920x1080:r=30", "-i", audioPath];
  }
  const args = [...inputArgs, "-map", "0:v:0", "-map", "1:a:0", "-vf", "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-r", "30", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", "-y", outputPath];
  const proc = Bun.spawn([FFMPEG, "-hide_banner", "-loglevel", "error", ...args], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exitCode !== 0) throw new Error("FFmpeg render failed: " + stderr.slice(0, 1200));
  const info = await stat(outputPath);
  if (info.size < 1024) throw new Error("Rendered MP4 is unexpectedly small");
  const host = PUBLIC_DOMAIN ? "https://" + PUBLIC_DOMAIN : "http://localhost:" + PORT;
  return { ok: true, artifact_id: id, artifact_url: host + "/artifacts/" + id + ".mp4", format: "mp4", bytes: info.size, video_codec: "h264", audio_codec: "aac", duration_source: "audio", note: "Rendered from supplied audio and optional background. Verify Quran text and recitation alignment before publication." };
}

Bun.serve({ port: PORT, async fetch(req) {
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname === "/health") return Response.json({ ok: true, service: "qaf-media-pipeline", ffmpeg: true });
  if (req.method === "GET" && url.pathname.startsWith("/artifacts/")) {
    const name = url.pathname.slice("/artifacts/".length);
    if (!/^[0-9a-f-]{36}\.mp4$/.test(name)) return new Response("Not found", { status: 404 });
    const path = join(OUT, name);
    try { await stat(path); return new Response(Bun.file(path), { headers: { "content-type": "video/mp4", "content-disposition": 'inline; filename="quran-ai-factory.mp4"', "cache-control": "public, max-age=86400" } }); }
    catch { return new Response("Not found", { status: 404 }); }
  }
  if (req.method === "POST" && url.pathname === "/render") {
    if (!KEY || req.headers.get("authorization") !== "Bearer " + KEY) return Response.json({ error: "Unauthorized" }, { status: 401 });
    try { const body = await req.json(); return Response.json(await render(body)); }
    catch (error) { return Response.json({ error: String(error).slice(0, 1500) }, { status: 422 }); }
  }
  return new Response("Not found", { status: 404 });
} });
console.log("Quran AI Factory media pipeline listening on " + PORT);
