import { expect, test } from "vitest";
import { unfence } from "../../src/harness/model-calls.ts";

test("unfence removes one outer markdown code fence and leaves other text alone", () => {
  expect(unfence('```json\n{"a":1}\n```')).toBe('{"a":1}');
  expect(unfence('```\n{"a":1}\n```\n')).toBe('{"a":1}');
  expect(unfence('{"a":"```"}')).toBe('{"a":"```"}');
});
