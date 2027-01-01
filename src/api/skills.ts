/** Routes that list, read and install the bundled agent skills. */
import { resolve } from "node:path";
import { z } from "zod";
import { Nonblank, SkillDocument, SkillInstallBody, SkillInstallResult, SkillSummary } from "../models.ts";
import { installSkill, listSkills, readSkill } from "../skill.ts";
import { route } from "./route.ts";
import type { Route } from "./route.ts";

export function skillRoutes(): Array<Route> {
  const named = z.strictObject({ name: Nonblank });
  return [
    route({
      method: "GET", path: "/api/skills", parameters: z.strictObject({}), output: z.array(SkillSummary),
      run: (_params, { context }) => listSkills(context.skillsRoot),
    }),
    route({
      method: "GET", path: "/api/skills/:name", parameters: named.extend({ file: Nonblank.default("SKILL.md") }), output: SkillDocument,
      run: ({ name, file }, { context }) => readSkill(context.skillsRoot, name, file),
    }),
    route({
      method: "POST", path: "/api/skills/:name/install", parameters: named, body: SkillInstallBody, output: SkillInstallResult,
      run: ({ params, body }, { context }) => installSkill(context.skillsRoot, params.name, { directory: resolve(context.cwd, body.directory), force: body.force }),
    }),
  ];
}
