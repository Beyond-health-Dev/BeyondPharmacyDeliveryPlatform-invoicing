import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "../route";

const mocks = vi.hoisted(() => ({
  after: vi.fn<(task: () => Promise<void>) => void>(),
  generate: vi.fn(),
  fetch: vi.fn(),
  inWindow: vi.fn(),
}));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: mocks.after,
}));
vi.mock("@/lib/cron", () => ({
  getVancouverDeliveryDateInfo: () => ({ dateKey: "2026-12-12" }),
  isVancouverSixAmWindow: mocks.inWindow,
  generateRecurringOrders: mocks.generate,
  formatGenerationMessage: () => "Fixture",
}));

const run = (attempt = 0, token = "fixture") =>
  GET(
    new NextRequest("https://incoming.example.test/api/cron/generate-recurring?continuation=" + attempt, {
      headers: { authorization: "Bearer " + token },
    }),
  );

describe("recurring job continuation", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", "fixture");
    vi.stubEnv("AUTH_URL", "https://delivery.example.test/");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", undefined);
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.inWindow.mockReturnValue(true);
    mocks.generate.mockResolvedValue({ unprocessed: 3 });
    mocks.fetch.mockResolvedValue({ ok: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });
  it("uses the configured HTTPS origin and refuses redirects", async () => {
    expect((await run()).status).toBe(200);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    await mocks.after.mock.calls[0][0]();
    const [dest, init] = mocks.fetch.mock.calls[0];
    expect(String(dest)).toBe("https://delivery.example.test/api/cron/generate-recurring?continuation=1");
    expect(init).toMatchObject({ redirect: "error", headers: { authorization: "Bearer fixture" } });
  });
  it("can use the deployment's production host when AUTH_URL is absent", async () => {
    vi.stubEnv("AUTH_URL", undefined);
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "app.example.test");
    mocks.inWindow.mockReturnValue(false);
    await run(4);
    await mocks.after.mock.calls[0][0]();
    expect(String(mocks.fetch.mock.calls[0][0])).toBe(
      "https://app.example.test/api/cron/generate-recurring?continuation=5",
    );
  });
  it.each(["", "invalid", "http://app.example.test", "https://app.example.test/other"])(
    "preserves the manual recovery notice for missing or invalid configuration %s",
    async (origin) => {
      vi.stubEnv("AUTH_URL", origin);
      await run(2);
      expect(mocks.generate).toHaveBeenCalledWith(
        expect.any(Date),
        expect.objectContaining({ autoContinuing: false, notifyOnIncomplete: true }),
      );
      expect(mocks.after).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );
  it("does not forward a preview job to the production fallback", async () => {
    vi.stubEnv("AUTH_URL", undefined);
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "production.example.test");
    await run();
    expect(mocks.after).not.toHaveBeenCalled();
  });
  it("stops after the last leg or when the work is complete", async () => {
    await run(5);
    mocks.generate.mockResolvedValue({ unprocessed: 0 });
    await run();
    expect(mocks.after).not.toHaveBeenCalled();
  });
  it("keeps authentication and the Vancouver generation window", async () => {
    expect((await run(1, "invalid")).status).toBe(401);
    mocks.inWindow.mockReturnValue(false);
    expect((await (await run()).json()).skipped).toBe(true);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.after).not.toHaveBeenCalled();
  });
});
