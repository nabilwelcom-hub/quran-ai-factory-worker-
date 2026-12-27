import { describe, expect, test } from "bun:test";
import { routeQuranRun } from "./orchestration.ts";

const approvedRun = {
  run_id: "test-render",
  plan: {
    kind: "quran_render",
    audio_url: "https://media.example.org/recitation.mp3",
    render_plan: {
      status: "ready_for_renderer",
      background_url: "https://media.example.org/background.jpg",
      gates: { quran_text_verified: true, alignment_human_reviewed: true, human_approved: true, background_licenses_verified: true },
      scenes: [{
        start_ms: 0, end_ms: 1800, background_asset_id: "approved-background-1",
        words: [{ text: "بِسْمِ", start_ms: 0, end_ms: 700 }, { text: "اللَّهِ", start_ms: 700, end_ms: 1800 }]
      }]
    }
  }
};

describe("Quran AI Factory LangGraph routing and safety gates", () => {
  test("routes a fully approved render plan to the media pipeline", async () => {
    expect(await routeQuranRun(approvedRun)).toEqual({ action: "render", reason: "" });
  });

  test("allows the built-in solid background when no licensed visual asset is configured", async () => {
    const run = structuredClone(approvedRun);
    delete run.plan.render_plan.background_url;
    run.plan.render_plan.background_style = "solid_dark";
    run.plan.render_plan.scenes[0].background_asset_id = "builtin-solid-dark";
    expect(await routeQuranRun(run)).toEqual({ action: "render", reason: "" });
  });

  test("routes a valid list of specialist task IDs to agent execution", async () => {
    expect(await routeQuranRun({ run_id: "agent-run", plan: { kind: "factory_agent_run", task_ids: ["task-1", "task-2"] } }))
      .toEqual({ action: "agents", reason: "" });
  });

  test("blocks malformed agent task lists", async () => {
    const result = await routeQuranRun({ run_id: "agent-run", plan: { kind: "factory_agent_run", task_ids: [] } });
    expect(result.action).toBe("blocked");
    expect(result.reason).toContain("INVALID_AGENT_RUN");
  });

  test("blocks malformed audio alignment jobs before calling the provider", async () => {
    const result = await routeQuranRun({ run_id: "test-audio", plan: { kind: "audio_alignment" } });
    expect(result.action).toBe("blocked");
    expect(result.reason).toContain("ALIGNMENT_INPUT_INVALID");
  });


  test("routes a well-formed Quran alignment draft to the aligner", async () => {
    const result = await routeQuranRun({
      run_id: "alignment-run",
      plan: {
        kind: "audio_alignment",
        job_id: "audio-job-1",
        audio_url: "https://media.example.org/recitation.mp3",
        canonical_text: "بِسْمِ اللَّهِ",
        canonical_reference: "https://api.quran.com/api/v4/verses/by_chapter/1"
      }
    });
    expect(result).toEqual({ action: "align", reason: "" });
  });

  test("blocks alignment jobs without a canonical source reference", async () => {
    const result = await routeQuranRun({
      run_id: "alignment-run",
      plan: { kind: "audio_alignment", audio_url: "https://media.example.org/recitation.mp3", canonical_text: "بِسْمِ اللَّهِ" }
    });
    expect(result.action).toBe("blocked");
    expect(result.reason).toContain("ALIGNMENT_INPUT_INVALID");
  });

  test("blocks alignment jobs with non-Quran canonical source hosts", async () => {
    const result = await routeQuranRun({
      run_id: "alignment-run",
      plan: {
        kind: "audio_alignment",
        job_id: "audio-job-1",
        audio_url: "https://media.example.org/recitation.mp3",
        canonical_text: "بِسْمِ اللَّهِ",
        canonical_reference: "https://example.org/fake-quran"
      }
    });
    expect(result.action).toBe("blocked");
    expect(result.reason).toContain("approved HTTPS origins");
  });

  test("blocks malformed jobs", async () => {
    const result = await routeQuranRun({ plan: { kind: "quran_render" } });
    expect(result.action).toBe("blocked");
    expect(result.reason).toContain("INVALID_RUN");
  });

  test("blocks render plans without human approval gates", async () => {
    const run = structuredClone(approvedRun);
    run.plan.render_plan.gates.human_approved = false;
    const result = await routeQuranRun(run);
    expect(result.action).toBe("blocked");
    expect(result.reason).toContain("human approval");
  });

  test("blocks missing or malformed word timings", async () => {
    const run = structuredClone(approvedRun);
    run.plan.render_plan.scenes[0].words[1].start_ms = 500;
    const result = await routeQuranRun(run);
    expect(result.action).toBe("blocked");
    expect(result.reason).toContain("invalid text or timing");
  });

  test("blocks non-HTTPS audio URLs", async () => {
    const run = structuredClone(approvedRun);
    run.plan.audio_url = "http://media.example.org/recitation.mp3";
    const result = await routeQuranRun(run);
    expect(result.action).toBe("blocked");
    expect(result.reason).toContain("credential-free HTTPS");
  });
});
