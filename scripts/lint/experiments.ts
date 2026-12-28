import { relative, sep } from "node:path";

// The parts of Oxlint's rule context this plugin reads; oxlint does not export the type.
type Context = {
  readonly cwd: string;
  readonly filename: string;
  report(descriptor: { node: object; message: string }): void;
};

const experimentFile = /^experiments\/[^/]+\/experiment\.ts$/;

export default {
  meta: { name: "experiments" },
  rules: {
    "only-experiment-file": {
      create(context: Context) {
        return {
          Program(node: object) {
            const path = relative(context.cwd, context.filename).split(sep).join("/");
            if (path.startsWith("experiments/") && !experimentFile.test(path)) {
              context.report({
                node,
                message: "Only experiments/<name>/experiment.ts is allowed under experiments/; run setup, calibration and recording through the evals CLI.",
              });
            }
          },
        };
      },
    },
  },
};
