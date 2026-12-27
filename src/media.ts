import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const PORT = Number(Bun.env.PORT || 8080);
const KEY = Bun.env.ORCHESTRATOR_API_KEY || "";
const PUBLIC_DOMAIN = (Bun.env.RAILWAY_PUBLIC_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
const OUT = Bun.env.MEDIA_OUTPUT_DIR || "/tmp/qaf-media";
await mkdir(OUT, { recursive: true });
const filterProbe = Bun.spawn(["ffmpeg", "-hide_banner", "-filters"], { stdout: "pipe", stderr: "ignore" });
const filterList = await new Response(filterProbe.stdout).text();
await filterProbe.exited;
const subtitlesSupported = /\bsubtitles\b/.test(filterList);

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

function assTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 10));
  const cs = total % 100;
  const seconds = Math.floor(total / 100) % 60;
  const minutes = Math.floor(total / 6000) % 60;
  const hours = Math.floor(total / 360000);
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function assEscape(value: unknown): string {
  return String(value ?? "").replace(/\\/g, "\\\\").replace(/{/g, "\\{").replace(/}/g, "\\}").replace(/\r?\n/g, " ");
}

function buildSubtitles(renderPlan: any): string | null {
  if (!renderPlan || !Array.isArray(renderPlan.scenes) || !renderPlan.scenes.length) return null;
  const events: string[] = [];
  for (const scene of renderPlan.scenes) {
    if (!Array.isArray(scene.words) || !scene.words.length) continue;
    const words = [...scene.words].sort((a, b) => Number(a.start_ms) - Number(b.start_ms));
    const valid = words.every((word, i) =>
      typeof word.text === "string" && word.text.trim() &&
      Number.isFinite(Number(word.start_ms)) && Number.isFinite(Number(word.end_ms)) &&
      Number(word.end_ms) > Number(word.start_ms) &&
      (i === 0 || Number(word.start_ms) >= Number(words[i - 1].end_ms))
    );
    if (!valid) throw new Error("Invalid approved Quran word text/timing in render plan");
    const start = Number(scene.start_ms ?? words[0].start_ms);
    const end = Number(scene.end_ms ?? words[words.length - 1].end_ms);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start ||
        Number(words[0].start_ms) < start || Number(words[words.length - 1].end_ms) > end) {
      throw new Error("Invalid Quran scene boundaries");
    }
    const karaoke = words.map((word, i) => {
      const nextStart = i + 1 < words.length ? Number(words[i + 1].start_ms) : end;
      const durationCs = Math.max(1, Math.round((nextStart - Number(word.start_ms)) / 10));
      return `{\\kf${durationCs}}${assEscape(word.text)}`;
    }).join(" ");
    events.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Quran,,0,0,0,,{\\an2\\q2}${karaoke}`);
  }
  if (!events.length) return null;
  return [
    "[Script Info]",
    "Title: Quran AI Factory word-synced captions",
    "ScriptType: v4.00+",
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "YCbCr Matrix: TV.709",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Quran,DejaVu Sans,54,&H00FFFFFF,&H0000D7FF,&HAA101827,&H80101827,0,0,0,0,100,100,0,0,1,3,1,2,90,90,110,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...events
  ].join("\n");
}

async function render(body: any) {
  const audioUrl = safeHttps(body.audio_url || body.plan?.audio_url || body.plan?.audio?.url, "audio_url");
  const backgroundUrl = body.background_url || body.plan?.background_url || body.plan?.render_plan?.background_url || body.plan?.background?.url;
  const id = randomUUID();
  const audioPath = join(OUT, id + ".audio");
  const imagePath = join(OUT, id + ".image");
  const outputPath = join(OUT, id + ".mp4");
  const subtitlePath = join(OUT, id + ".ass");
  await download(audioUrl, audioPath);
  let inputArgs: string[];
  if (backgroundUrl) {
    await download(safeHttps(backgroundUrl, "background_url"), imagePath);
    inputArgs = ["-loop", "1", "-framerate", "30", "-i", imagePath, "-i", audioPath];
  } else {
    inputArgs = ["-f", "lavfi", "-i", "color=c=0x101827:s=1920x1080:r=30", "-i", audioPath];
  }
  const subtitleText = buildSubtitles(body.plan?.render_plan || body.render_plan);
  let videoFilter = "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,format=yuv420p";
  if (subtitleText) {
    await writeFile(subtitlePath, subtitleText, "utf8");
    const escaped = subtitlePath.replace(/\\\\/g, "\\\\\\\\").replace(/:/g, "\\\\:");
    videoFilter += `,subtitles='${escaped}':fontsdir='/usr/share/fonts'`;
  }
  const args = [...inputArgs, "-map", "0:v:0", "-map", "1:a:0", "-vf", videoFilter, "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-r", "30", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", "-y", outputPath];
  const proc = Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", ...args], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exitCode !== 0) throw new Error("FFmpeg render failed: " + stderr.slice(0, 1200));
  const info = await stat(outputPath);
  if (info.size < 1024) throw new Error("Rendered MP4 is unexpectedly small");
  const host = PUBLIC_DOMAIN ? "https://" + PUBLIC_DOMAIN : "http://localhost:" + PORT;
  return { ok: true, artifact_id: id, artifact_url: host + "/artifacts/" + id + ".mp4", format: "mp4", bytes: info.size, video_codec: "h264", audio_codec: "aac", duration_source: "audio", note: subtitleText ? "Rendered supplied audio with exact approved Quran word text and timed karaoke highlighting from the human-reviewed plan. Verify Arabic shaping and synchronization before publication." : "Rendered supplied audio with optional background and no Quran text overlay; a reviewed word-timing render plan was not provided." };
}

Bun.serve({ port: PORT, async fetch(req) {
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname === "/health") return Response.json({ ok: true, service: "qaf-media-pipeline", ffmpeg: true, subtitles_supported: subtitlesSupported });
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
