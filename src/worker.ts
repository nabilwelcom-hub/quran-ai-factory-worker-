import "./media.ts";
import { routeQuranRun } from "./orchestration.ts";

const API_URL = (Bun.env.ORCHESTRATOR_API_URL || "").replace(/\/$/, "");
const API_KEY = Bun.env.ORCHESTRATOR_API_KEY || "";
const PIPELINE_URL = (Bun.env.MEDIA_PIPELINE_URL || "").replace(/\/$/, "");
const BASE44_CALLBACK_URL = (Bun.env.BASE44_CALLBACK_URL || "").replace(/\/$/, "");
const BASE44_AGENT_TASK_URL = (Bun.env.BASE44_AGENT_TASK_URL || "").replace(/\/$/, "");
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

async function processRun(run: any) {
  const route = await routeQuranRun(run);
  if (route.action === "agents") {
    await processAgentRun(run);
    return;
  }
  if (route.action === "blocked") {
    await api("/v1/worker/blocked", { run_id: run.run_id, reason: route.reason });
    console.warn("Blocked job by LangGraph safety gate", run.plan?.kind, run.run_id);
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
