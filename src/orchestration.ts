import { Annotation, END, START, StateGraph } from "@langchain/langgraph";

type Action = "pending" | "render" | "agents" | "blocked";

const WorkflowState = Annotation.Root({
  run: Annotation<any>,
  action: Annotation<Action>,
  reason: Annotation<string>,
});

function validateRenderPlan(run: any): string {
  const plan = run?.plan;
  if (typeof plan?.audio_url !== "string") return "RENDER_GATE_CLOSED: approved audio_url is missing.";
  try {
    const audio = new URL(plan.audio_url);
    if (audio.protocol !== "https:" || audio.username || audio.password) {
      return "RENDER_GATE_CLOSED: audio_url must be a credential-free HTTPS URL.";
    }
  } catch {
    return "RENDER_GATE_CLOSED: audio_url is invalid.";
  }

  const render = plan.render_plan;
  if (!render || render.status !== "ready_for_renderer" || !Array.isArray(render.scenes) || render.scenes.length === 0) {
    return "RENDER_GATE_CLOSED: a ready render plan with scenes is required.";
  }
  const gates = render.gates || {};
  const requiredGates = ["quran_text_verified", "alignment_human_reviewed", "human_approved", "background_licenses_verified"];
  if (!requiredGates.every((key) => gates[key] === true)) {
    return "RENDER_GATE_CLOSED: Quran text, human-reviewed alignment, human approval, and background license gates must all be true.";
  }
  if (typeof render.background_url !== "string" || !render.background_url.startsWith("https://")) {
    return "RENDER_GATE_CLOSED: an approved HTTPS background asset is required.";
  }

  for (let sceneIndex = 0; sceneIndex < render.scenes.length; sceneIndex++) {
    const scene = render.scenes[sceneIndex];
    if (!scene || typeof scene.background_asset_id !== "string" || !scene.background_asset_id ||
        !Array.isArray(scene.words) || scene.words.length === 0) {
      return `RENDER_GATE_CLOSED: scene ${sceneIndex + 1} is missing its approved background or word timings.`;
    }
    const start = Number(scene.start_ms);
    const end = Number(scene.end_ms);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      return `RENDER_GATE_CLOSED: scene ${sceneIndex + 1} has invalid boundaries.`;
    }
    let previousEnd = start;
    for (let wordIndex = 0; wordIndex < scene.words.length; wordIndex++) {
      const word = scene.words[wordIndex];
      const wordStart = Number(word?.start_ms);
      const wordEnd = Number(word?.end_ms);
      if (typeof word?.text !== "string" || !word.text.trim() ||
          !Number.isInteger(wordStart) || !Number.isInteger(wordEnd) ||
          wordStart < start || wordEnd <= wordStart || wordEnd > end ||
          (wordIndex > 0 && wordStart < previousEnd)) {
        return `RENDER_GATE_CLOSED: scene ${sceneIndex + 1}, word ${wordIndex + 1} has invalid text or timing.`;
      }
      previousEnd = wordEnd;
    }
  }
  return "";
}

const validateRun = (state: typeof WorkflowState.State) => {
  const run = state.run;
  if (!run || typeof run.run_id !== "string" || !run.run_id.trim()) {
    return { action: "blocked" as const, reason: "INVALID_RUN: run_id is required." };
  }
  if (run.plan?.kind === "factory_agent_run") {
    const ids = run.plan.task_ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20 ||
        ids.some((id: unknown) => typeof id !== "string" || !id.trim()) ||
        new Set(ids).size !== ids.length) {
      return { action: "blocked" as const, reason: "INVALID_AGENT_RUN: one to twenty unique task IDs are required." };
    }
    return { action: "agents" as const, reason: "" };
  }
  const reason = run.plan?.kind === "quran_render"
    ? validateRenderPlan(run)
    : "AUDIO_ALIGNMENT_PROVIDER_NOT_CONFIGURED: this worker only accepts factory_agent_run or approved quran_render jobs. Audio transcription and word alignment remain blocked until a verified provider and human review are connected.";
  return reason
    ? { action: "blocked" as const, reason }
    : { action: "pending" as const, reason: "" };
};

const prepareRender = (_state: typeof WorkflowState.State) => ({ action: "render" as const, reason: "" });
const prepareAgents = (_state: typeof WorkflowState.State) => ({ action: "agents" as const, reason: "" });
const blockUnsupported = (state: typeof WorkflowState.State) => ({
  action: "blocked" as const,
  reason: state.reason || "RENDER_GATE_CLOSED: job did not pass validation.",
});

export const quranWorkflow = new StateGraph(WorkflowState)
  .addNode("validate_run", validateRun)
  .addNode("prepare_render", prepareRender)
  .addNode("prepare_agents", prepareAgents)
  .addNode("block_unsupported", blockUnsupported)
  .addEdge(START, "validate_run")
  .addConditionalEdges(
    "validate_run",
    (state) => state.action === "blocked" ? "block_unsupported"
      : state.action === "agents" ? "prepare_agents" : "prepare_render",
    ["prepare_render", "prepare_agents", "block_unsupported"],
  )
  .addEdge("prepare_render", END)
  .addEdge("prepare_agents", END)
  .addEdge("block_unsupported", END)
  .compile();

export async function routeQuranRun(run: any): Promise<{ action: Action; reason: string }> {
  const result = await quranWorkflow.invoke({ run, action: "pending", reason: "" });
  return { action: result.action, reason: result.reason };
}
