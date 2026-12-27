import { describe, expect, test } from "bun:test";
import { routeQuranRun } from "./orchestration.ts";

describe("Quran AI Factory LangGraph routing", () => {
  test("routes approved quran_render plans to the media pipeline", async () => {
    const result = await routeQuranRun({ run_id: "test-render", plan: { kind: "quran_render" } });
    expect(result.action).toBe("render");
    expect(result.reason).toBe("");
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
});
