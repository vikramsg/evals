/**
 * ACE (https://arxiv.org/abs/2510.04618) over one context file, ported from Ax's `AxACE.compile` and its playbook
 * helpers (https://github.com/ax-llm/ax), so that the same replies and feedback lead to the same playbooks:
 *
 * - each epoch visits every example in order: the current playbook, rendered under the starting file, is scored on
 *   every example and this example's feedback goes to the Reflector, which may refine its reflection over several
 *   rounds; the Curator then turns the reflection into ADD, UPDATE and REMOVE operations on the playbook;
 * - a full section loses its weakest unprotected bullet to an ADD, and bullets with the same content merge;
 * - a playbook whose text a proposal must not contain is rolled back to the last valid one before it is scored;
 * - the finished playbook is scored once more after the last epoch.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Context, ContextOptimization, TrialFeedback } from "../models.ts";
import { rolePrompt } from "./shared.ts";
import type { EvaluateTexts, Example, StructuredCaller } from "./shared.ts";

type AceSettings = Extract<ContextOptimization, { optimizer: "ace" }>["ace"];
const Metadata = z.record(z.string(), z.json());
type Metadata = z.infer<typeof Metadata>;
type Bullet = {
  id: string;
  section: string;
  content: string;
  helpfulCount: number;
  harmfulCount: number;
  createdAt: string;
  updatedAt: string;
  metadata?: Metadata;
};
type Playbook = {
  version: number;
  sections: Record<string, Array<Bullet>>;
  stats: { bulletCount: number; helpfulCount: number; harmfulCount: number; tokenEstimate: number };
  updatedAt: string;
  description?: string;
};
type OperationTarget = { section: string; bulletId?: string; metadata?: Metadata };
/** A Curator operation, trimmed: an ADD or UPDATE has content, and any may name a bullet. */
type CuratorOperation =
  | (OperationTarget & { type: "ADD"; content: string })
  | (OperationTarget & { type: "UPDATE"; content: string })
  | (OperationTarget & { type: "REMOVE" });
/** An operation ready to apply: an UPDATE or REMOVE names the bullet it changes. */
type ResolvedOperation =
  | (OperationTarget & { type: "ADD"; content: string })
  | (OperationTarget & { type: "UPDATE"; bulletId: string; content: string })
  | (OperationTarget & { type: "REMOVE"; bulletId: string });
type BulletTag = { id: string; tag: string };
type Reflection = z.infer<typeof ReflectorReply>;

const reflectionField = (meaning: string) => z.string().describe(meaning);
const reflectionFields = {
  reasoning: reflectionField("Step-by-step analysis of generator performance"),
  errorIdentification: reflectionField("Specific mistakes detected"),
  rootCauseAnalysis: reflectionField("Underlying cause of the error"),
  correctApproach: reflectionField("What the generator should do differently"),
  keyInsight: reflectionField("Reusable insight to remember"),
};
const bulletTagsMeaning = "Array of {id, tag} entries referencing playbook bullets";
// Ax keeps only the well-formed tags of a reply, which may hold a single tag or junk where an array belongs.
const ReflectorReply = z.object({
  ...reflectionFields,
  bulletTags: z.unknown().transform((raw): Array<BulletTag> =>
    (Array.isArray(raw) ? raw : [raw]).flatMap((tag: unknown) => {
      const parsed = z.object({ id: z.string(), tag: z.string() }).safeParse(tag);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
});
const reflectorSchema = z.toJSONSchema(
  z.object({ ...reflectionFields, bulletTags: z.array(z.object({ id: z.string(), tag: z.enum(["helpful", "harmful", "neutral"]) })).describe(bulletTagsMeaning) }),
  { target: "draft-7" },
);

const curatorTarget = {
  section: z.string().trim().min(1),
  bulletId: z.string().trim().min(1).optional(),
  metadata: Metadata.optional(),
};
const CuratorReply = z.object({
  reasoning: z.string().describe("Justification for the proposed updates"),
  operations: z
    .array(
      z.discriminatedUnion("type", [
        z.object({ ...curatorTarget, type: z.enum(["ADD", "UPDATE"]), content: z.string().trim().min(1) }),
        z.object({ ...curatorTarget, type: z.literal("REMOVE"), content: z.string().optional() }),
      ]),
    )
    .describe(
      'List of operations, each {type: "ADD"|"UPDATE"|"REMOVE", section, content}. Emit an operation ONLY when the playbook should actually change. If nothing should change, return an empty array — never emit an ADD whose content just acknowledges that no change is needed (e.g. "No update required", "Keep the existing rule unchanged"). Each ADD content must be a standalone, reusable rule.',
    ),
});
const curatorSchema = z.toJSONSchema(CuratorReply, { target: "draft-7" });

// Ax drops a Curator ADD that only acknowledges that nothing changed. "No <subject>" counts only with a qualifier, so
// that prohibitions such as "No new dependencies without review." stay.
function isNoOpAcknowledgment(content: string): boolean {
  const noOpSubjects = [
    "no update",
    "no updates",
    "no change",
    "no changes",
    "no modification",
    "no modifications",
    "no edit",
    "no edits",
    "no revision",
    "no revisions",
    "no action",
    "no adjustment",
    "no adjustments",
    "no new",
    "no additional",
    "no further",
  ];
  const noOpQualifiers = ["needed", "required", "necessary", "warranted"];
  const noOpMarkers = ["no-op", "noop"];
  const noOpPhrases = ["nothing to add", "nothing to change", "nothing to update", "nothing to modify", "nothing to revise", "nothing needs", "nothing further"];
  const noOpKeepPrefixes = ["keep the existing", "leave the existing", "retain the existing", "preserve the existing"];
  const noOpStasis = ["unchanged", "as is", "as-is", "intact", "in place"];
  const noOpRemains = ["remains correct", "remains unchanged", "remains the same", "remains valid", "remains accurate", "already correct"];
  const noOpReferents = ["existing", "current", "rule", "guideline", "guidance", "playbook", "bullet", "entry"];
  const c = content.toLowerCase().trim();
  return (
    c.length > 0 &&
    (noOpMarkers.some((marker) => c.startsWith(marker)) ||
      (includesAny(c, noOpSubjects) && includesAny(c, noOpQualifiers)) ||
      includesAny(c, noOpPhrases) ||
      (noOpKeepPrefixes.some((prefix) => c.startsWith(prefix)) && includesAny(c, noOpStasis)) ||
      (includesAny(c, noOpRemains) && includesAny(c, noOpReferents)))
  );
}

/** Whether `text` contains any of `words`. */
function includesAny(text: string, words: ReadonlyArray<string>): boolean {
  return words.some((word) => text.includes(word));
}

/** The Curator's operations, trimmed, without empty or no-op ones and without repeats. */
function normalizeOperations(operations: z.infer<typeof CuratorReply>["operations"]): Array<CuratorOperation> {
  const seen = new Set<string>();
  return operations.flatMap((operation): Array<CuratorOperation> => {
    // `CuratorReply` already rejects an ADD or UPDATE without content.
    const content = operation.content?.trim() ?? "";
    if (operation.type === "ADD" && isNoOpAcknowledgment(content)) {
      return [];
    }
    // A REMOVE's content is dropped, but still tells repeats apart, as in Ax.
    const key = [operation.type, operation.section, content, operation.bulletId ?? ""].join(":");
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    const target = { section: operation.section, ...(operation.bulletId ? { bulletId: operation.bulletId } : null), ...(operation.metadata ? { metadata: { ...operation.metadata } } : null) };
    return [operation.type === "REMOVE" ? { ...target, type: "REMOVE" } : { ...target, type: operation.type, content }];
  });
}


const locateBullet = (playbook: Playbook, id: string) => Object.values(playbook.sections).flatMap((bullets) => bullets).find((bullet) => bullet.id === id);

/** The bullets already taken by an operation, and per section the reflection's tagged bullets still to hand out. */
type TargetClaims = { playbook: Playbook; used: Set<string>; queues: Map<string, { harmful: Array<string>; primary: Array<string> }> };

/** Takes ids off the front of `list` until one is unused, and returns it. */
function shiftUnused(used: ReadonlySet<string>, list: Array<string>): string | undefined {
  while (list.length > 0) {
    const candidate = list.shift();
    if (candidate !== undefined && !used.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** Claims a bullet of `section` for an operation: a harmful-tagged one, else another tagged one, else the first unused. */
function claimTarget({ playbook, used, queues }: TargetClaims, section: string): string | undefined {
  const queue = queues.get(section);
  const candidate = (queue && (shiftUnused(used, queue.harmful) ?? shiftUnused(used, queue.primary)))
    ?? (playbook.sections[section] ?? []).find((bullet) => !used.has(bullet.id))?.id;
  if (candidate !== undefined) {
    used.add(candidate);
  }
  return candidate;
}

/**
 * Gives each UPDATE and REMOVE without a bullet one in its section: first a bullet the reflection tagged harmful,
 * then one it tagged otherwise, then the first unused bullet of the section. Operations left without one are dropped.
 */
function resolveTargets(operations: ReadonlyArray<CuratorOperation>, playbook: Playbook, reflection: Reflection): Array<ResolvedOperation> {
  const used = new Set(operations.flatMap(({ bulletId }) => (bulletId === undefined ? [] : [bulletId])));
  const queues = new Map<string, { harmful: Array<string>; primary: Array<string> }>();
  for (const { id, tag } of reflection.bulletTags) {
    const bullet = used.has(id) ? undefined : locateBullet(playbook, id);
    if (bullet) {
      const queue = queues.get(bullet.section) ?? { harmful: [], primary: [] };
      queue[tag === "harmful" ? "harmful" : "primary"].push(bullet.id);
      queues.set(bullet.section, queue);
    }
  }
  const claims: TargetClaims = { playbook, used, queues };
  return operations.flatMap((operation): Array<ResolvedOperation> => {
    if (operation.type === "ADD") {
      return [operation];
    }
    const id = operation.bulletId ?? claimTarget(claims, operation.section);
    return id === undefined ? [] : [{ ...operation, bulletId: id }];
  });
}

function recomputeStats(playbook: Playbook): void {
  const bullets = Object.values(playbook.sections).flat();
  playbook.stats = {
    bulletCount: bullets.length,
    helpfulCount: bullets.reduce((sum, bullet) => sum + bullet.helpfulCount, 0),
    harmfulCount: bullets.reduce((sum, bullet) => sum + bullet.harmfulCount, 0),
    tokenEstimate: bullets.reduce((sum, bullet) => sum + Math.ceil(bullet.content.length / 4), 0),
  };
}

function bulletId(section: string): string {
  const prefix = section.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-+|-+$/g, "").slice(0, 6);
  return `${prefix || "ctx"}-${randomBytes(4).toString("hex")}`;
}

/** A bullet's rank for pruning: its net score, its helpful marks, then when it was last updated. */
function bulletRank(bullet: Bullet): [number, number, number] {
  const recency = Date.parse(bullet.updatedAt);
  return [bullet.helpfulCount - bullet.harmfulCount * 2, bullet.helpfulCount, Number.isFinite(recency) ? recency : Number.POSITIVE_INFINITY];
}

/** Removes the unprotected bullet with the lowest net score, then fewest helpful marks, then oldest update. */
function pruneForAddition(section: Array<Bullet>, protectedIds: ReadonlySet<string>): Bullet | undefined {
  let weakest = -1;
  for (const [index, bullet] of section.entries()) {
    const weakestBullet = section[weakest];
    if (protectedIds.has(bullet.id)) {
      continue;
    }
    if (!weakestBullet) {
      weakest = index;
      continue;
    }
    if (ranksBelow(bulletRank(bullet), bulletRank(weakestBullet))) {
      weakest = index;
    }
  }
  return weakest === -1 ? undefined : section.splice(weakest, 1)[0];
}

/** Whether rank `a` sorts before rank `b`, comparing place by place. */
function ranksBelow(a: [number, number, number], b: [number, number, number]): boolean {
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) || (a[0] === b[0] && a[1] === b[1] && a[2] < b[2]);
}

/**
 * Makes room for a bullet: prunes the weakest unprotected bullet when the section is full. Returns the ids it removed,
 * or undefined when the section is full and every bullet is protected.
 */
function makeRoom(section: Array<Bullet>, settings: AceSettings, protectedIds: ReadonlySet<string>): Array<string> | undefined {
  if (section.length < settings.maxSectionSize) {
    return [];
  }
  const pruned = pruneForAddition(section, protectedIds);
  return pruned && [pruned.id];
}

/** Adds the operation's bullet to the section; returns the ids it changed. */
function applyAdd(section: Array<Bullet>, operation: Extract<ResolvedOperation, { type: "ADD" }>, now: string): Array<string> {
  const id = operation.bulletId ?? bulletId(operation.section);
  section.push({ id, section: operation.section, content: operation.content, helpfulCount: 0, harmfulCount: 0, createdAt: now, updatedAt: now, ...(operation.metadata ? { metadata: { ...operation.metadata } } : null) });
  return [id];
}

/** Rewrites the named bullet of the section, if it is there; returns the ids it changed. */
function applyUpdate(section: Array<Bullet>, operation: Extract<ResolvedOperation, { type: "UPDATE" }>, now: string): Array<string> {
  const bullet = section.find(({ id }) => id === operation.bulletId);
  if (!bullet) {
    return [];
  }
  bullet.content = operation.content;
  bullet.updatedAt = now;
  if (operation.metadata) {
    bullet.metadata = { ...bullet.metadata, ...operation.metadata };
  }
  return [bullet.id];
}

/** Removes the named bullet of the section, if it is there; returns the ids it changed. */
function applyRemove(section: Array<Bullet>, operation: Extract<ResolvedOperation, { type: "REMOVE" }>): Array<string> {
  const index = section.findIndex(({ id }) => id === operation.bulletId);
  const [removed] = index >= 0 ? section.splice(index, 1) : [];
  return removed ? [removed.id] : [];
}

/** Applies operations in place and returns the ids of the bullets they changed. */
function applyOperations(playbook: Playbook, operations: ReadonlyArray<ResolvedOperation>, settings: AceSettings): Array<string> {
  const changed: Array<string> = [];
  const now = new Date().toISOString();
  const protectedIds = new Set(operations.flatMap((operation) => (operation.type === "UPDATE" ? [operation.bulletId] : [])));
  for (const operation of operations) {
    if (!playbook.sections[operation.section] && settings.allowDynamicSections) {
      playbook.sections[operation.section] = [];
    }
    const section = playbook.sections[operation.section];
    if (!section) {
      continue;
    }
    switch (operation.type) {
      case "ADD": {
        const pruned = makeRoom(section, settings, protectedIds);
        changed.push(...(pruned ? [...pruned, ...applyAdd(section, operation, now)] : []));
        break;
      }
      case "UPDATE":
        changed.push(...applyUpdate(section, operation, now));
        break;
      case "REMOVE":
        changed.push(...applyRemove(section, operation));
        break;
      default:
        operation satisfies never;
    }
  }
  recomputeStats(playbook);
  playbook.updatedAt = now;
  return changed;
}

function tagBullet(playbook: Playbook, { id, tag }: BulletTag): void {
  const bullet = locateBullet(playbook, id);
  if (bullet) {
    bullet.helpfulCount += tag === "helpful" ? 1 : 0;
    bullet.harmfulCount += tag === "harmful" ? 1 : 0;
    bullet.updatedAt = new Date().toISOString();
    recomputeStats(playbook);
  }
}

/** Merges bullets of a section whose trimmed, lowercased content is equal into the first, adding their marks. */
function dedupe(playbook: Playbook): void {
  for (const [name, bullets] of Object.entries(playbook.sections)) {
    const seen = new Map<string, Bullet>();
    playbook.sections[name] = bullets.filter((bullet) => {
      const key = bullet.content.trim().toLowerCase();
      const existing = seen.get(key);
      if (existing) {
        existing.helpfulCount += bullet.helpfulCount;
        existing.harmfulCount += bullet.harmfulCount;
        existing.updatedAt = bullet.updatedAt;
        return false;
      }
      seen.set(key, bullet);
      return true;
    });
  }
  recomputeStats(playbook);
}

/** The playbook as the Reflector and Curator read it, bullet ids included. */
function playbookMarkdown(playbook: Playbook): string {
  const sections = Object.entries(playbook.sections).map(([name, bullets]) => {
    const body = bullets.map(({ id, content }) => `- [${id}] ${content}`).join("\n");
    return `### ${name}\n${body || "_(empty)_"}`;
  });
  const header = playbook.description ? `## Context Playbook\n${playbook.description.trim()}\n` : "## Context Playbook\n";
  return `${header}\n${sections.join("\n\n")}`.trim();
}

const playbookInput = (playbook: Playbook) => JSON.stringify({ markdown: playbookMarkdown(playbook), structured: playbook });
const clone = (playbook: Playbook): Playbook => structuredClone(playbook);

/** The starting file with the playbook's bullets appended under "Learned guidance". */
function renderPlaybook(context: Context, playbook: { sections: Record<string, ReadonlyArray<{ content: string }>> }): string {
  const sections = Object.entries(playbook.sections).flatMap(([heading, section]) => {
    if (section.length === 0) {
      return [];
    }
    const bullets = section.map(({ content }) => `- ${content.replaceAll("\r\n", "\n").replaceAll(/\n(?=[^\n])/g, "\n  ")}`);
    return [`### ${heading}\n\n${bullets.join("\n")}`];
  });
  if (sections.length === 0) {
    return context.content;
  }
  const separator = context.content === "" || context.content.endsWith("\n\n") ? "" : context.content.endsWith("\n") ? "\n" : "\n\n";
  return `${context.content}${separator}## Learned guidance\n\n${sections.join("\n\n")}\n`;
}

/** The structured model caller, settings and playbook ACE's Reflector and Curator work with. */
type AceLearner = { call: StructuredCaller; settings: AceSettings; playbook: Playbook };

/**
 * Asks the Reflector about one scored example up to `maxReflectorRounds` times, each round seeing the last
 * reflection, until it reports no error.
 */
async function reflect({ call, settings, playbook }: AceLearner, example: Example & { prompt: string }, answer: object, score: number): Promise<Reflection> {
  let previous: Reflection | undefined;
  for (let round = 0; round < Math.max(settings.maxReflectorRounds, 1); round++) {
    const reflection = await call(
      rolePrompt("Analyze the generator's answer: name its mistakes, their root cause, the correct approach and a reusable insight, and tag the playbook bullets that helped or harmed it.", [
        { name: "question", meaning: "Original task input serialized as JSON", value: JSON.stringify(example) },
        { name: "generator_answer", meaning: "Generator output serialized as JSON", value: JSON.stringify(answer) },
        { name: "playbook", meaning: "Current context playbook rendered as markdown", value: playbookInput(playbook) },
        { name: "feedback", meaning: "External feedback or reward signal", value: Number.isFinite(score) ? `Metric score: ${score}` : undefined },
        { name: "previous_reflection", meaning: "Most recent reflection JSON when running multi-round refinement", value: previous ? JSON.stringify(previous) : undefined },
      ]),
      ReflectorReply,
      reflectorSchema,
    );
    previous = reflection;
    const errorText = reflection.errorIdentification.toLowerCase().trim();
    if (errorText.length === 0 || errorText.startsWith("no error") || errorText.startsWith("resolved")) {
      break;
    }
  }
  if (!previous) {
    throw new Error("the Reflector never ran");
  }
  return previous;
}

/** The empty playbook ACE starts from, describing the starting file to the Reflector and Curator. */
function initialPlaybook(context: Context): Playbook {
  const guidance = "State general repository principles only; never name specific task files, features, flags, commands or wording from the examples.";
  return {
    version: 1,
    // ACE starts without sections; with dynamic sections disabled the Curator needs a section it can write to.
    sections: { Guidelines: [] },
    stats: { bulletCount: 0, helpfulCount: 0, harmfulCount: 0, tokenEstimate: 0 },
    updatedAt: new Date().toISOString(),
    // The Reflector and Curator see the playbook, not the base instruction a generator would read.
    description: `${guidance}\n\nStarting repository guidance (read-only):\n\n${context.content}`,
  };
}

/** Asks the Curator for the playbook updates a reflection calls for, ready to apply. */
async function curate(call: StructuredCaller, playbook: Playbook, reflection: Reflection, example: Example & { prompt: string }): Promise<Array<ResolvedOperation>> {
  const curator = await call(
    rolePrompt("Propose the playbook updates the reflection calls for.", [
      { name: "playbook", meaning: "Current playbook serialized as JSON", value: playbookInput(playbook) },
      { name: "reflection", meaning: "Latest reflection output serialized as JSON", value: JSON.stringify(reflection) },
      { name: "question_context", meaning: "Original task input serialized as JSON", value: JSON.stringify(example) },
      { name: "token_budget", meaning: "Approximate token budget for curator response", value: "1024" },
    ]),
    CuratorReply,
    curatorSchema,
  );
  return resolveTargets(normalizeOperations(curator.operations), playbook, reflection);
}

/**
 * A validator for playbooks: it returns the text a playbook renders to when that text is the starting context or
 * `validate` accepts it, and undefined otherwise. It remembers refused texts and does not validate them again.
 */
function playbookValidator(context: Context, validate: (value: string) => string | undefined): (candidate: Playbook) => string | undefined {
  const refusedTexts = new Set<string>();
  return (candidate) => {
    const text = renderPlaybook(context, candidate);
    if (refusedTexts.has(text)) {
      return undefined;
    }
    if (text === context.content || validate(text) === undefined) {
      return text;
    }
    refusedTexts.add(text);
    return undefined;
  };
}

/** Reflects on one example's feedback, then applies the Curator's updates and the reflection's tags to `playbook`. */
async function learnFromFeedback(learner: AceLearner, example: Example & { prompt: string }, feedback: TrialFeedback): Promise<void> {
  const { call, settings, playbook } = learner;
  const reflection = await reflect(learner, example, { review: feedback.response, judgeReasons: feedback.reasons }, feedback.score);
  const operations = await curate(call, playbook, reflection, example);
  const changed = operations.length > 0 ? applyOperations(playbook, operations, settings) : [];
  for (const tag of reflection.bulletTags) {
    tagBullet(playbook, tag);
  }
  if (changed.length > 0) {
    dedupe(playbook);
  }
}

/** What ACE searches from and through: the starting file, how texts are scored and validated, and whether to stop. */
export type AceSearch = {
  context: Context;
  evaluate: EvaluateTexts;
  validate: (value: string) => string | undefined;
  stopped: () => boolean;
};

/** Runs ACE on `search.context`, scoring every text through `evaluate`; the search's state is what `evaluate` remembers. */
export async function optimizeWithAce(
  settings: AceSettings,
  call: StructuredCaller,
  examples: ReadonlyArray<Example & { prompt: string }>,
  { context, evaluate, validate, stopped }: AceSearch,
): Promise<void> {
  await evaluate([context.content], examples);
  if (stopped()) {
    return;
  }

  let playbook = initialPlaybook(context);
  let lastValid = { text: context.content, playbook: clone(playbook) };
  const validTextOf = playbookValidator(context, validate);

  for (let epoch = 0; epoch < Math.max(settings.maxEpochs, 1); epoch++) {
    for (const [index, example] of examples.entries()) {
      const text = validTextOf(playbook);
      if (text === undefined) {
        // Reflection must see the playbook that produced the feedback, even when this candidate was rejected.
        playbook = clone(lastValid.playbook);
      } else {
        lastValid = { text, playbook: clone(playbook) };
      }
      const judged = await evaluate([lastValid.text], examples);
      if (stopped()) {
        return;
      }
      const feedback = judged[index];
      if (!feedback) {
        throw new Error(`no feedback for ${example.task} slot ${example.slot}`);
      }
      await learnFromFeedback({ call, settings, playbook }, example, feedback);
    }
  }
  const text = validTextOf(playbook);
  if (text !== undefined) {
    await evaluate([text], examples);
  }
}
