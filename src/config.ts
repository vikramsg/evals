import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { safeParseJson } from "./json.ts";
import { HarnessName, HarnessProfile, Model, Nonblank } from "./models.ts";

/**
 * The evals settings: where the fixture repository and the runs are, the judge and optimizer `model`, and the harness
 * profiles task sessions can run on, by name, with the one used when `--harness` is not given.
 */
export const Config = z
  .strictObject({
    repo: Nonblank.optional(),
    runsDir: Nonblank.optional(),
    model: Model.optional(),
    harnesses: z.record(HarnessName, HarnessProfile).optional(),
    defaultHarness: HarnessName.optional(),
  })
  .refine(
    ({ harnesses, defaultHarness }) => defaultHarness === undefined || Object.hasOwn(harnesses ?? {}, defaultHarness),
    { message: "defaultHarness must name one of harnesses", path: ["defaultHarness"] },
  );
export type Config = z.infer<typeof Config>;

const ConfigEnvironment = z.object({
  EVALS_CONFIG: Nonblank.optional(),
  EVALS_REPO: Nonblank.optional(),
  EVALS_RUNS_DIR: Nonblank.optional(),
  XDG_CONFIG_HOME: z.string().optional(),
});

function absoluteLocations({ repo, runsDir }: Pick<Config, "repo" | "runsDir">, from: string): Pick<Config, "repo" | "runsDir"> {
  return {
    ...(repo !== undefined && { repo: resolve(from, repo) }),
    ...(runsDir !== undefined && { runsDir: resolve(from, runsDir) }),
  };
}

async function readConfigFile(file: string, explicit: boolean, read: (file: string) => Promise<string>): Promise<Config> {
  let content: string;
  try {
    content = await read(file);
  } catch (error) {
    if (!explicit && error instanceof Error && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw new Error(`cannot read evals config ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const parsed = safeParseJson(content, Config);
  if (parsed.kind === "json") {
    throw new Error(`invalid evals config ${file}: expected valid JSON`, { cause: parsed.error });
  }
  if (parsed.kind === "schema") {
    throw new Error(`invalid evals config ${file}: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export async function loadConfig(
  options: { file?: string | undefined; cwd: string; home: string; env: NodeJS.ProcessEnv },
  read = (file: string) => readFile(file, "utf8"),
): Promise<Config> {
  const { cwd, home, env } = options;
  const { EVALS_CONFIG: explicit, EVALS_REPO: repo, EVALS_RUNS_DIR: runsDir, XDG_CONFIG_HOME: xdg } = ConfigEnvironment.parse({
    ...env,
    EVALS_CONFIG: options.file ?? env.EVALS_CONFIG,
  });
  const file = explicit === undefined
    ? resolve(xdg && isAbsolute(xdg) ? xdg : resolve(home, ".config"), "evals", "config.json")
    : resolve(cwd, explicit);
  const settings = await readConfigFile(file, explicit !== undefined, read);
  return { ...settings, ...absoluteLocations(settings, dirname(file)), ...absoluteLocations({ repo, runsDir }, cwd) };
}

export async function resolveRunsDir(
  config: Config,
  cwd: string,
  out: string | undefined,
  repository: () => Promise<string>,
): Promise<string> {
  if (out !== undefined) {
    return resolve(cwd, out);
  }
  return config.runsDir ?? resolve(await repository(), ".evals", "runs");
}

/** The profile named `opencode`, else the only OpenCode profile; undefined when there is neither. */
function openCodeDefault(harnesses: Readonly<Record<string, HarnessProfile>>): string | undefined {
  if (Object.hasOwn(harnesses, "opencode")) {
    return "opencode";
  }
  const opencode = Object.entries(harnesses).filter(([, profile]) => profile.kind === "opencode");
  return opencode.length === 1 ? opencode[0]?.[0] : undefined;
}

/**
 * The harness profile task sessions run on: the one `name` gives, else the config's `defaultHarness`, else the profile
 * named `opencode`, else the only OpenCode profile. Throws when none of them resolves.
 */
export function resolveHarness(config: Pick<Config, "harnesses" | "defaultHarness">, name?: string): { name: string; profile: HarnessProfile } {
  const harnesses = config.harnesses ?? {};
  const configured = Object.keys(harnesses);
  const chosen = name ?? config.defaultHarness ?? openCodeDefault(harnesses);
  if (chosen === undefined) {
    throw new Error("no harness to run task sessions on: add `harnesses` to the evals config, with `defaultHarness` when there are several, or pass --harness <name>");
  }
  const profile = harnesses[chosen];
  if (!Object.hasOwn(harnesses, chosen) || profile === undefined) {
    throw new Error(`no harness ${chosen} in the evals config; it has ${configured.length === 0 ? "none" : configured.join(", ")}`);
  }
  return { name: chosen, profile };
}

/** The judge and optimizer model: `judge`, from `--judge`, else the config's `model`. Throws when neither is given. */
export function resolveJudge(config: Pick<Config, "model">, judge?: Model): Model {
  const model = judge ?? config.model;
  if (model === undefined) {
    throw new Error("no judge model: set `model` in the evals config or pass --judge <provider>/<model>[#<variant>]");
  }
  return model;
}
