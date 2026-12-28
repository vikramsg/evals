/**
 * Blind judging of one case, a rubric and a submission, and whether a judgment passes. The judge is one model call
 * through the host's OpenCode, with no tools, whose answer must match a strict JSON schema of the rubric's checks. Its
 * prompt holds the rubric, the task materials, the judge-only example and the submission, and nothing about the
 * variant, the context or the session that produced it.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AskedQuestion, Case, InvalidReply, Judgment, ModelReport, Outcome, OutcomeSpec, Rubric, Submission } from "./models.ts";
import { jsonReplyInstruction, unfence } from "./opencode/host.ts";
import type { ModelCaller } from "./opencode/host.ts";
import { notStarted } from "./orchestration.ts";
import type { Budget } from "./orchestration.ts";

export function newBlindId(): string {
  return randomBytes(6).toString("hex");
}

/** What the judge is shown of a captured outcome, for a task whose outcome is `spec`. */
function submissionOf(spec: OutcomeSpec, outcome: Pick<Extract<Outcome, { kind: "captured" }>, "files" | "session">): Submission {
  const { end, response } = outcome.session;
  return { files: outcome.files, ...(spec.kind === "response" && { response }), ...(end.kind === "asked" && { questions: end.questions }) };
}

/** The case a judge scores for a captured outcome of a task with this rubric and outcome. */
export function caseOf(rubric: Rubric, spec: OutcomeSpec, outcome: Pick<Extract<Outcome, { kind: "captured" }>, "files" | "session">): Case {
  return { rubric, submission: submissionOf(spec, outcome) };
}

const renderQuestion = (question: AskedQuestion) =>
  [
    `### ${question.header || "Question"}`,
    question.question,
    ...question.options.map((option) => `- ${option.label}${option.description ? `: ${option.description}` : ""}`),
    `${question.multiple ? "Several options may be chosen." : "One option may be chosen."}${question.custom ? " The user may also type their own answer." : ""}`,
  ].join("\n\n");

/** The outcome as the judge sees it: the question the session stopped at, the final response and the captured files. */
function renderSubmission(submission: Submission): string {
  return [
    ...(submission.questions ? [`## Question raised to the user\n\nThe session stopped here, waiting for the user's answer.\n\n${submission.questions.map(renderQuestion).join("\n\n")}`] : []),
    ...(submission.response === undefined ? [] : [`## Submitted response\n\n${submission.response}`]),
    ...Object.entries(submission.files).map(([path, content]) => `## Submitted \`${path}\`\n\n${content === null ? "(the file does not exist)" : "````markdown\n" + content + "\n````"}`),
  ].join("\n\n");
}

export function judgePrompt({ rubric, submission }: Case): string {
  const checks = rubric.checks.map((check) => `- \`${check.id}\`: ${check.question}`).join("\n");
  return [
    `You are grading one submission for this task: ${rubric.task}`,
    "Answer every check from the material below only, each with a one-sentence reason.",
    `# Checks\n\n${checks}`,
    `# Task materials\n\n${rubric.materials}`,
    `# Example of a good outcome\n\nThis is one acceptable outcome, for reference only. A submission does not need to match its wording or structure.\n\n${rubric.example}`,
    `# Submission\n\n${renderSubmission(submission)}`,
    jsonReplyInstruction(z.toJSONSchema(verdictSchema(rubric), { target: "draft-7" })),
  ].join("\n\n");
}

const CheckAnswer = z.strictObject({ passed: z.boolean(), reason: z.string() });

/** The verdict for `rubric`: an answer to exactly its checks, and nothing else. */
export function verdictSchema(rubric: Rubric) {
  return z.strictObject({ checks: z.strictObject(Object.fromEntries(rubric.checks.map((check) => [check.id, CheckAnswer]))) });
}

/** A JSON string decoded into its value; malformed JSON is a validation issue, not a thrown `SyntaxError`. */
const JsonString = z.codec(z.string(), z.unknown(), {
  decode: (text, context) => {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed;
    } catch (error) {
      context.issues.push({ code: "invalid_format", format: "json", input: text, message: message(error) });
      return z.NEVER;
    }
  },
  encode: (value) => JSON.stringify(value),
});

/**
 * Parses the judge's reply. Fails unless it is one JSON object, optionally in one markdown code fence, that answers
 * exactly the rubric's checks.
 */
export function parseVerdict(rubric: Rubric, reply: string) {
  return JsonString.pipe(verdictSchema(rubric)).safeDecode(unfence(reply));
}

/** Whether a scored judgment passes: every required check of the rubric passed. Other checks are only reported. */
export function passes(rubric: Rubric, judgment: Extract<Judgment, { kind: "scored" }>): boolean {
  return rubric.checks.every((check) => !check.required || judgment.checks[check.id]?.passed === true);
}

/**
 * The fraction of the rubric's required checks a scored judgment passed, in [0, 1]; 1 when the rubric has no required
 * check, as {@link passes} passes it. Only the search learns from it; comparisons count passes.
 */
export function requiredCheckScore(rubric: Rubric, judgment: Extract<Judgment, { kind: "scored" }>): number {
  const required = rubric.checks.filter((check) => check.required);
  if (required.length === 0) {
    return 1;
  }
  return required.filter((check) => judgment.checks[check.id]?.passed === true).length / required.length;
}

/** What a judgment cost: its scored call, if any, and every judge call whose reply was not a valid verdict. */
export function judgmentCostUSD(judgment: Judgment): number {
  const invalid = (judgment.invalidReplies ?? []).reduce((sum, reply) => sum + reply.report.costUSD, 0);
  switch (judgment.kind) {
    case "scored":
      return invalid + judgment.report.costUSD;
    case "error":
      return invalid;
    default:
      return judgment satisfies never;
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One judge call's answer with what it cost, or, when the reply is empty, why it did not answer. */
type JudgeReply = { kind: "answered"; report: ModelReport } | { kind: "unanswered"; reason: string; report: ModelReport };

/** Calls the judge model once. Rejects when the call fails. */
async function callJudge(judge: ModelCaller, prompt: string, signal: AbortSignal): Promise<JudgeReply> {
  const report = await judge(prompt, signal);
  return report.response.trim() === "" ? { kind: "unanswered", reason: "the judge gave an empty reply", report } : { kind: "answered", report };
}

/** A reply as a scored judgment, or why it is not a valid verdict. */
function verdictOf(rubric: Rubric, blindId: string, reply: JudgeReply): Extract<Judgment, { kind: "scored" }> | InvalidReply {
  if (reply.kind === "unanswered") {
    return { error: reply.reason, report: reply.report };
  }
  const verdict = parseVerdict(rubric, reply.report.response);
  if (!verdict.success) {
    return { error: z.prettifyError(verdict.error), report: reply.report };
  }
  return { kind: "scored", blindId, checks: verdict.data.checks, report: reply.report };
}

/**
 * Judges one blinded case. When the response is unanswered or is not a valid verdict, a second call judges the same
 * prompt once more; each invalid reply is kept in `invalidReplies`. A failed call, or a second invalid reply, becomes an
 * `error` judgment. Failed calls are not retried. `limits.timeoutMs` bounds the whole judgment, retry included.
 */
export async function judgeCase(
  judge: ModelCaller,
  blindId: string,
  item: Case,
  limits: { timeoutMs: number; signal: AbortSignal },
): Promise<Judgment> {
  /** Judge calls per judgment: one, and one more when the first is unanswered or is not a valid verdict. */
  const maxCalls = 2;
  const deadline = AbortSignal.any([limits.signal, AbortSignal.timeout(limits.timeoutMs)]);
  const prompt = judgePrompt(item);
  const invalidReplies: Array<InvalidReply> = [];
  const withInvalid = () => (invalidReplies.length > 0 ? { invalidReplies } : {});
  for (let call = 0; call < maxCalls; call += 1) {
    let reply: JudgeReply;
    try {
      reply = await callJudge(judge, prompt, deadline);
    } catch (error) {
      return { kind: "error", blindId, error: message(error), ...withInvalid() };
    }
    const verdict = verdictOf(item.rubric, blindId, reply);
    if ("kind" in verdict) {
      return { ...verdict, ...withInvalid() };
    }
    invalidReplies.push(verdict);
  }
  return { kind: "error", blindId, error: invalidReplies.at(-1)?.error ?? "the judge gave no reply", invalidReplies };
}

/**
 * Judges one case if `limits.budget` admits new work, and records what the judgment cost. When it does not, the case
 * is not judged and the judgment is an `error` that cost nothing.
 */
export async function judgeCaseUnderBudget(
  judge: ModelCaller,
  blindId: string,
  item: Case,
  limits: { timeoutMs: number; signal: AbortSignal; budget: Budget },
): Promise<Judgment> {
  if (!limits.budget.admit()) {
    return { kind: "error", blindId, error: notStarted };
  }
  const judgment = await judgeCase(judge, blindId, item, limits);
  limits.budget.spend(judgmentCostUSD(judgment));
  return judgment;
}
