import { describe, it, expect } from "vitest";
import {
  DeliveryPersonIndex,
  recurringPeopleMatch,
  type RecurringPersonInput,
} from "../recurringDuplicateGuard";
describe("recurring identity index", () => {
  it("preserves the earliest compatible profile across verified and fallback identities", () => {
    const rows: RecurringPersonInput[] = [];
    const index = new DeliveryPersonIndex();
    for (const patientId of ["one", "two", null]) {
      for (const patientName of ["Sam Example", "Example Sam", "Pat Example"]) {
        for (const patientPhone of [null, "6045550001", "6045550002"]) {
          for (const deliveryAddress of ["7 Test St", "7 Test Street", "Unit 3 7 Test St"]) {
            for (const deliveryCity of ["Surrey", "Delta"]) {
              const row = {
                patientId,
                patientName,
                patientPhone,
                deliveryAddress,
                deliveryCity,
                deliveryPostalCode: "V1V1V1",
              };
              const expected = rows.find((other) => recurringPeopleMatch(row, other));
              expect(index.find("surrey:1", row)).toBe(expected);
              expect(index.find("surrey:2", row)).toBeUndefined();
              if (!expected) {
                rows.push(row);
                index.add("surrey:1", row);
              }
            }
          }
        }
      }
    }
  });
  it("narrows 1000 distinct patients at one facility before fuzzy comparison", () => {
    const index = new DeliveryPersonIndex();
    let comparisons = 0;
    for (let i = 0; i < 1000; i++) {
      const person = {
        patientId: String(i),
        patientName: "Shared name",
        patientPhone: null,
        deliveryAddress: "Sample Street",
        deliveryCity: "Surrey",
        deliveryPostalCode: "V1V1V1",
      };
      expect(
        index.find("s", person, () => {
          comparisons++;
          return true;
        }),
      ).toBeUndefined();
      index.add("s", person);
    }
    expect(comparisons).toBe(0);
  });
});
