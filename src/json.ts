/** The one place evals decodes JSON text; every caller validates the value with a schema right away. */
import { z } from "zod";

/** A JSON string decoded into its value; malformed JSON is a validation issue, not a thrown `SyntaxError`. */
export const JsonText = z.codec(z.string(), z.unknown(), {
  decode: (text, context) => {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed;
    } catch (error) {
      context.issues.push({ code: "invalid_format", format: "json", input: text, message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  },
  encode: (value) => JSON.stringify(value),
});
