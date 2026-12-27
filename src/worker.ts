import "./media.ts";
import { routeQuranRun } from "./orchestration.ts";

const API_URL = (Bun.env.ORCHESTRATOR_API_URL || "").replace(/\/$/, "");
const API_KEY = Bun.env.ORCHESTRATOR_API_KEY || "";
const PIPELINE_URL = (Bun.env.MEDIA_PIPELINE_URL || "").replace(/\/$/, "");
const BASE44_CALLBACK_URL = (Bun.env.BASE44_CALLBACK_URL || "").replace(/\/$/, "");
const BASE44_AGENT_TASK_URL = (Bun.env.BASE44_AGENT_TASK_URL || "").replace(/\/$/, "");
const BASE44_ALIGNMENT_CALLBACK_URL = (Bun.env.BASE44_ALIGNMENT_CALLBACK_URL || "").replace(/\/$/, "");
const ELEVENLABS_API_KEY = Bun.env.ELEVENLABS_API_KEY || "";
const POLL_MS = Math.max(1000, Number(Bun.env.POLL_INTERVAL_MS || 3000));
const WORKER_ID = Bun.env.WORKER_ID || "qaf-worker";

if (!API_URL || !API_KEY) {
  console.error("Missing ORCHESTRATOR_API_URL or ORCHESTRATOR_API_KEY");
  process.exit(1);
}

let stopping = false;
process.on("SIGTERM", () => { stopping = true; });
process.on("SIGINT", () => { stopping = true; });

async function api(path: string, body?: unknown) {
  const response = await fetch(API_URL + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000)
  });
  const text = await response.text();
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 1000) }; }
  if (!response.ok) throw new Error(`API ${response.status}: ${JSON.stringify(data)}`);
  return data;
}

async function sleep(ms: number) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function callAgentEndpoint(body: any) {
  const response = await fetch(BASE44_AGENT_TASK_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000)
  });
  const raw = await response.text();
  let data: any;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw: raw.slice(0, 1000) }; }
  if (!response.ok) throw Object.assign(new Error(`Base44 agent endpoint HTTP ${response.status}: ${JSON.stringify(data)}`), { status: response.status });
  return data;
}

async function processAgentRun(run: any) {
  if (!BASE44_AGENT_TASK_URL) {
    await api("/v1/worker/blocked", { run_id: run.run_id, reason: "BASE44_AGENT_TASK_URL is not configured; AI agent execution endpoint is unavailable." });
    return;
  }
  const results: any[] = [];
  for (const taskId of run.plan.task_ids) {
    try {
      const result = await callAgentEndpoint({ action: "execute", run_id: run.run_id, task_id: taskId });
      results.push({ task_id: taskId, status: result.status || "blocked" });
    } catch (error: any) {
      if (error.status >= 400 && error.status < 500) {
        await api("/v1/worker/blocked", { run_id: run.run_id, reason: String(error).slice(0, 500) });
      } else {
        await api("/v1/worker/requeue", { run_id: run.run_id, reason: String(error).slice(0, 500) });
      }
      return;
    }
  }
  try {
    await callAgentEndpoint({ action: "complete", run_id: run.run_id, task_results: results });
    await api("/v1/worker/complete", {
      run_id: run.run_id,
      result: { kind: "factory_agent_run", task_results: results, status: "review_required" }
    });
    console.log("Completed AI agent run", run.run_id, "tasks:", results.length);
  } catch (error) {
    console.error("Agent run finalization failed", run.run_id, error);
    await api("/v1/worker/requeue", { run_id: run.run_id, reason: String(error).slice(0, 500) });
  }
}


function normalizeArabicToken(value: string): string {
  return value.normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, "")
    .replace(/[\u0640\p{P}\p{S}]/gu, "")
    .toLowerCase();
}

async function processAlignment(run: any) {
  if (!ELEVENLABS_API_KEY) {
    await api("/v1/worker/blocked", { run_id: run.run_id, reason: "ELEVENLABS_API_KEY is not configured; Arabic forced alignment is safely paused." });
    return;
  }
  const plan = run.plan;
  try {
    const audioUrl = new URL(plan.audio_url);
    if (audioUrl.protocol !== "https:" || audioUrl.username || audioUrl.password) throw new Error("Audio URL must be credential-free HTTPS.");
    const audioResponse = await fetch(audioUrl, { redirect: "error", signal: AbortSignal.timeout(120_000) });
    if (!audioResponse.ok || !audioResponse.body) throw new Error("Audio download failed: HTTP " + audioResponse.status);
    const declaredSize = Number(audioResponse.headers.get("content-length") || 0);
    if (declaredSize > 100 * 1024 * 1024) throw new Error("Audio exceeds the 100 MB alignment limit.");
    const audioBytes = await audioResponse.arrayBuffer();
    if (!audioBytes.byteLength || audioBytes.byteLength > 100 * 1024 * 1024) throw new Error("Audio is empty or exceeds the 100 MB alignment limit.");

    const form = new FormData();
    form.append("file", new Blob([audioBytes], { type: audioResponse.headers.get("content-type") || "audio/mpeg" }), "quran-recitation.audio");
    form.append("text", plan.canonical_text);
    const alignedResponse = await fetch("https://api.elevenlabs.io/v1/forced-alignment", {
      method: "POST",
      headers: { "xi-api-key": ELEVENLABS_API_KEY },
      body: form,
      signal: AbortSignal.timeout(15 * 60_000)
    });
    const raw = await alignedResponse.text();
    let aligned: any;
    try { aligned = raw ? JSON.parse(raw) : {}; } catch { aligned = {}; }
    if (!alignedResponse.ok) throw new Error("ElevenLabs alignment failed: HTTP " + alignedResponse.status + " " + raw.slice(0, 500));
    if (!Array.isArray(aligned.words) || !aligned.words.length) throw new Error("Alignment provider returned no word timings.");

    const canonicalWords = plan.canonical_text.trim().split(/\s+/);
    if (aligned.words.length !== canonicalWords.length) throw new Error("Alignment word count differs from the canonical transcript; manual reconciliation is required.");
    const words = aligned.words.map((word: any, index: number) => {
      const providerToken = normalizeArabicToken(String(word.text || ""));
      const canonicalToken = normalizeArabicToken(canonicalWords[index]);
      const start = Number(word.start);
      const end = Number(word.end);
      if (!providerToken || providerToken !== canonicalToken || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
        throw new Error("Alignment token/timing mismatch at word " + (index + 1) + "; manual reconciliation is required.");
      }
      return { index: index + 1, text: canonicalWords[index], start_ms: Math.round(start * 1000), end_ms: Math.round(end * 1000) };
    });

    const result = {
      kind: "audio_alignment_draft",
      provider: "ElevenLabs Forced Alignment",
      job_id: String(plan.job_id || run.run_id),
      canonical_reference: plan.canonical_reference,
      canonical_text_sha256: new Bun.CryptoHasher("sha256").update(plan.canonical_text).digest("hex"),
      loss: Number.isFinite(Number(aligned.loss)) ? Number(aligned.loss) : null,
      words,
      human_review_required: true,
      approved: false
    };
    await api("/v1/worker/complete", { run_id: run.run_id, result });
    if (!BASE44_ALIGNMENT_CALLBACK_URL) throw new Error("BASE44_ALIGNMENT_CALLBACK_URL is not configured; alignment draft was not saved to Base44.");
    const callback = await fetch(BASE44_ALIGNMENT_CALLBACK_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ run_id: run.run_id, job_id: plan.job_id || run.run_id, result }),
      signal: AbortSignal.timeout(30_000)
    });
    if (!callback.ok) throw new Error("Base44 alignment callback failed: HTTP " + callback.status + " " + (await callback.text()).slice(0, 400));
    console.log("Saved Quran word alignment draft for human review", run.run_id, words.length);
  } catch (error) {
    const reason = String(error).slice(0, 700);
    await api("/v1/worker/blocked", { run_id: run.run_id, reason });
    console.error("Quran alignment blocked", run.run_id, reason);
  }
}

async function processRun(run: any) {
  let effectiveRun = run;
  if (run.plan?.kind === "quran_audio_job") {
    const reference = run.plan.quran_reference;
    const referenceWords = Array.isArray(reference?.verses)
      ? reference.verses.flatMap((verse: any) => (Array.isArray(verse.words) ? verse.words : [])
          .filter((word: any) => typeof word.text_uthmani === "string" && word.text_uthmani.trim())
          .map((word: any) => word.text_uthmani.trim()))
      : [];
    if (!referenceWords.length || !reference?.source_url || !run.plan.audio_file_uri) {
      await api("/v1/worker/blocked", { run_id: run.run_id, reason: "QURAN_REFERENCE_INVALID: uploaded audio job is missing its canonical Uthmani word reference." });
      return;
    }
    effectiveRun = {
      ...run,
      plan: {
        ...run.plan,
        kind: "audio_alignment",
        audio_url: run.plan.audio_file_uri,
        canonical_text: referenceWords.join(" "),
        canonical_reference: reference.source_url,
        job_id: run.plan.job_id || run.run_id
      }
    };
  }
  const route = await routeQuranRun(effectiveRun);
  if (route.action === "agents") {
    await processAgentRun(run);
    return;
  }
  if (route.action === "blocked") {
    await api("/v1/worker/blocked", { run_id: run.run_id, reason: route.reason });
    console.warn("Blocked job by LangGraph safety gate", run.plan?.kind, run.run_id);
    return;
  }
  if (route.action === "align") {
    await processAlignment(effectiveRun);
    return;
  }
  if (!PIPELINE_URL) {
    await api("/v1/worker/blocked", {
      run_id: run.run_id,
      reason: "MEDIA_PIPELINE_URL is not configured; audio/video rendering provider is not connected yet."
    });
    console.warn("Blocked run: media pipeline is not configured", run.run_id);
    return;
  }

  try {
    const response = await fetch(PIPELINE_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": `Bearer ${API_KEY}`,
        "x-qaf-worker": WORKER_ID
      },
      body: JSON.stringify({ run_id: run.run_id, project_id: run.project_id, command: run.command, plan: run.plan }),
      signal: AbortSignal.timeout(25 * 60_000)
    });
    const raw = await response.text();
    let result: any;
    try { result = raw ? JSON.parse(raw) : {}; } catch { result = { response_text: raw.slice(0, 12000) }; }

    if (!response.ok) {
      if (response.status >= 400 && response.status < 500) {
        await api("/v1/worker/blocked", { run_id: run.run_id, reason: `Media pipeline rejected job (${response.status}): ${raw.slice(0, 400)}` });
      } else {
        await api("/v1/worker/requeue", { run_id: run.run_id, reason: `Media pipeline temporary failure (${response.status})` });
      }
      return;
    }
    await api("/v1/worker/complete", { run_id: run.run_id, result });
    if (BASE44_CALLBACK_URL && run.plan?.kind === "quran_render") {
      try {
        const callback = await fetch(BASE44_CALLBACK_URL, {
          method: "POST",
          headers: { "content-type": "application/json", "authorization": `Bearer ${API_KEY}` },
          body: JSON.stringify({ run_id: run.run_id, job_id: run.plan?.job_id || run.run_id, result }),
          signal: AbortSignal.timeout(20_000)
        });
        if (!callback.ok) throw new Error(`Base44 callback HTTP ${callback.status}: ${(await callback.text()).slice(0, 500)}`);
        console.log("Base44 render job updated", run.plan?.job_id || run.run_id);
      } catch (callbackError) {
        console.error("Render completed but Base44 callback failed", run.run_id, callbackError);
      }
    }
    console.log("Completed render run", run.run_id);
  } catch (error) {
    console.error("Pipeline error", run.run_id, error);
    try {
      await api("/v1/worker/requeue", { run_id: run.run_id, reason: String(error).slice(0, 400) });
    } catch (requeueError) {
      console.error("Could not requeue run", run.run_id, requeueError);
    }
  }
}

console.log(`Quran AI Factory worker online: ${WORKER_ID}`);
while (!stopping) {
  try {
    const claim = await api("/v1/worker/claim", {});
    if (claim?.claimed && claim.run) await processRun(claim.run);
    else await sleep(POLL_MS);
  } catch (error) {
    console.error("Worker loop error", error);
    await sleep(Math.min(POLL_MS * 3, 15000));
  }
}
console.log("Worker stopped");
