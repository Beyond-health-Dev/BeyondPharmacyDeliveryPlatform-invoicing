import { describe, expect, it } from "vitest";
import { deliveryRetentionBoundary } from "../vancouverDate";
import { orderStatusWhere, externalStatusWhere } from "../orderFilters";

describe("nightly delivery retention", () => {
  it.each([
    ["2024-04-30T19:00:00Z", "2024-02-29", "08"],
    ["2025-04-30T19:00:00Z", "2025-02-28", "08"],
    ["2025-01-31T19:00:00Z", "2024-11-30", "08"],
    ["2025-05-09T19:00:00Z", "2025-03-09", "08"],
    ["2025-09-01T06:59:59Z", "2025-06-30", "07"],
    ["2025-09-01T07:00:00Z", "2025-07-01", "07"],
    ["2026-12-12T18:00:00Z", "2026-10-12", "07"],
  ])("keeps the entire Vancouver anniversary day at %s", (now, day, utcHour) => {
    const { serviceDay, cutoff } = deliveryRetentionBoundary(new Date(now));
    expect(serviceDay.toISOString()).toBe(day + "T00:00:00.000Z");
    expect(cutoff.toISOString()).toBe(day + "T" + utcHour + ":00:00.000Z");
  });

  it("matches both kinds of prior-day records without changing live status filters", () => {
    expect(orderStatusWhere("PRIOR_DAY_REVIEW")).toEqual({ priorDayReview: true });
    expect(externalStatusWhere("PRIOR_DAY_REVIEW", new Date())).toEqual({ priorDayReview: true });
    expect(orderStatusWhere("PICKED_UP")).toEqual({ status: "PICKED_UP" });
  });
});
