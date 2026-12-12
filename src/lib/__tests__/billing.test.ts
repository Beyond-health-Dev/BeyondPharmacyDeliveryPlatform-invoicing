import { expect, it } from "vitest";
import { cents, validMoney } from "../billing";
it("rounds legacy lines once and rejects new fractional cents", () => {
  expect(cents(10.075)).toBe(1008);
  expect(cents(1.005)).toBe(101);
  expect(validMoney(10.075)).toBe(false);
  expect(validMoney(9.99)).toBe(true);
  expect(cents(-1.05)).toBe(-105);
});
