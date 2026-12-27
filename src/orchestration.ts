import { Annotation, END, START, StateGraph } from "@langchain/langgraph";

type Action = "pending" | "render" | "blocked";

const WorkflowState = Annotation.Root({
  run: Annotation<any>,
  action: Annotation<Action>,
  reason: Annotation<string>,
});

const validateRun = (state: typeof WorkflowState.State) => {
  if (!state.run || typeof state.run.run_id !== "string" || !state.run.run_id) {
    return { action: "blocked" as const, reason: "INVALID_RUN: run_id is required." };
  }
  return { action: "pending" as const, reason: "" };
};

const prepareRender = (_state: typeof WorkflowState.State) => ({
  action: "render" as const,
  reason: "",
});

const blockUnsupported = (state: typeof WorkflowState.State) => ({
  action: "blocked" as const,
  reason: state.run?.plan?.kind === "quran_render"
    ? "INVALID_RUN: the render plan is incomplete."
    : "AUDIO_ALIGNMENT_PROVIDER_NOT_CONFIGURED: LangGraph routed this job to the safe blocked path. Transcription and word alignment require a verified provider and human review.",
});

export const quranWorkflow = new StateGraph(WorkflowState)
  .addNode("validate_run", validateRun)
  .addNode("prepare_render", prepareRender)
  .addNode("block_unsupported", blockUnsupported)
  .addEdge(START, "validate_run")
  .addConditionalEdges(
    "validate_run",
    (state) => state.action === "blocked"
      ? "block_unsupported"
      : state.run?.plan?.kind === "quran_render"
        ? "prepare_render"
        : "block_unsupported",
    ["prepare_render", "block_unsupported"],
  )
  .addEdge("prepare_render", END)
  .addEdge("block_unsupported", END)
  .compile();

export async function routeQuranRun(run: any): Promise<{ action: Action; reason: string }> {
  const result = await quranWorkflow.invoke({
    run,
    action: "pending",
    reason: "",
  });
  return { action: result.action, reason: result.reason };
}
