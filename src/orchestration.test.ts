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
      gates: {
        quran_text_verified: true,
        alignment_human_reviewed: true,
        human_approved: true,
        background_licenses_verified: true,
      },
      scenes: [{
        start_ms: 0,
        end_ms: 1800,
        background_asset_id: "approved-background-1",
        words: [
          { text: "بِسْمِ", start_ms: 0, end_ms: 700 },
          { text: "اللَّهِ", start_ms: 700, end_ms: 1800 },
        ],
      }],
    },
  },
};

describe("Quran AI Factory LangGraph safety gates", () => {
  test("routes a fully approved render plan to the media pipeline", async () => {
    const result = await routeQuranRun(approvedRun);
    expect(result).toEqual({ action: "render", reason: "" });
  });

  test("blocks audio alignment work until a verified provider is configured", async () => {
    const result = await routeQuranRun({ run_id: "test-audio", plan: { kind: "audio_alignment" } });
    expect(result.action).toBe("blocked");
    expect(result.reason).toContain("AUDIO_ALIGNMENT_PROVIDER_NOT_CONFIGURED");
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
