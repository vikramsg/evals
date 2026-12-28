/** What the search and its GEPA and ACE optimizers share: the examples they score on, and how they score and ask. */
import type { z } from "zod";
import type { TrialFeedback } from "../models.ts";

/** One search example: a trial slot of one searched task. */
export type Example = { task: string; slot: number };
/** Scores `texts`, one per context in order, on each example of `batch`, returning feedback in the order of `batch`. */
export type EvaluateTexts = (texts: ReadonlyArray<string>, batch: ReadonlyArray<Example>) => Promise<Array<TrialFeedback>>;
/** Asks the optimizer model one question whose answer must match `schema`, and returns the parsed answer. */
export type StructuredCaller = <T>(prompt: string, schema: z.ZodType<T>, jsonSchema: object) => Promise<T>;

/** A prompt for one optimizer role: what the role does, then each input under its name and meaning. */
export function rolePrompt(task: string, inputs: ReadonlyArray<{ name: string; meaning: string; value: unknown }>): string {
  const sections = inputs.flatMap(({ name, meaning, value }) => {
    if (value === undefined) {
      return [];
    }
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return [`## \`${name}\`: ${meaning}\n\n${text}`];
  });
  return [task, ...sections].join("\n\n");
}
