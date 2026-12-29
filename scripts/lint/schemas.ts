// The parts of Oxlint's rule context and AST this plugin reads; oxlint does not export the types.
type Node = { readonly type: string; readonly parent?: Node; readonly arguments?: ReadonlyArray<Node> };
type Context = { report(descriptor: { node: Node; message: string }): void };

/** Whether `node` is itself an argument of a call, such as a Zod refinement's callback. */
const isCallArgument = (node: Node) =>
  (node.parent?.type === "CallExpression" || node.parent?.type === "NewExpression") && node.parent.arguments?.includes(node) === true;

const message = "Schema modules hold Zod schemas and their types only; move this function to the module that uses it, or inline it as a schema callback.";

export default {
  meta: { name: "schemas" },
  rules: {
    pure: {
      create(context: Context) {
        const report = (node: Node) => context.report({ node, message });
        const unlessCallback = (node: Node) => {
          if (!isCallArgument(node)) {
            report(node);
          }
        };
        return { FunctionDeclaration: report, FunctionExpression: unlessCallback, ArrowFunctionExpression: unlessCallback };
      },
    },
  },
};
