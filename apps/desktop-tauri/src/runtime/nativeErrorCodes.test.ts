import { describe, expect, it } from "vitest";
import contract from "../../fixtures/native-runtime/error-codes.json";
import { NATIVE_ERROR_CODES } from "./nativeRuntime";

const repeated = (codes: readonly string[]) =>
  codes.filter((code, index) => codes.indexOf(code) !== index);
const without = (codes: readonly string[], others: readonly string[]) =>
  codes.filter((code) => !others.includes(code));

// The backend test `error_codes_match_the_shared_contract` in supervisor.rs
// takes the same fixture: both sides use the same names, in any order.
describe("native runtime error codes", () => {
  it("have a valid shared contract", () => {
    const codes = contract.errorCodes;
    expect(codes).not.toEqual([]);
    expect(codes.filter((code) => !/^[a-z][A-Za-z]*$/.test(code))).toEqual([]);
    expect(repeated(codes)).toEqual([]);
  });

  it("are exactly those of the shared contract", () => {
    expect({
      missing: without(contract.errorCodes, NATIVE_ERROR_CODES),
      unexpected: without(NATIVE_ERROR_CODES, contract.errorCodes),
      repeated: repeated(NATIVE_ERROR_CODES),
    }).toEqual({ missing: [], unexpected: [], repeated: [] });
  });
});
