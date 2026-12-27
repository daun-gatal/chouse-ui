import { describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";

import { server } from "@/test/mocks/server";
import { ApiError } from "./client";
import { fetchFleetBriefing } from "./fleet";

const BRIEFING = { generatedAt: 1, general: [], connections: [], ai: { changedToday: 0, undoable: 0 }, unavailable: [] };

describe("fleet API", () => {
  it("reads the briefing from the fleet route, not Chobi's", async () => {
    server.use(http.get("/api/fleet/briefing", () => HttpResponse.json({ success: true, data: BRIEFING })));
    expect(await fetchFleetBriefing()).toEqual(BRIEFING);
  });

  it("surfaces a refusal with its status, so the page can leave the strip out", async () => {
    server.use(http.get("/api/fleet/briefing", () => HttpResponse.json({ success: false, error: { code: "FORBIDDEN", message: "Permission 'fleet:view' required for this action" } }, { status: 403 })));
    const error = await fetchFleetBriefing().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ statusCode: 403 });
  });
});
