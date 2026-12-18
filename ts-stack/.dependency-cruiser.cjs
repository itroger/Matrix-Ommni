/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular-runtime",
      comment:
        "Runtime import cycles are forbidden. Type-only and dynamic-import-only cycles are ignored because they do not create runtime initialization cycles.",
      severity: "error",
      from: {},
      to: {
        circular: true,
        viaOnly: {
          dependencyTypesNot: ["type-only", "dynamic-import"],
        },
      },
    },
    {
      name: "no-dev-dependency-in-production",
      comment:
        "Production source may only import packages declared in dependencies/optionalDependencies/peerDependencies, not devDependencies.",
      severity: "error",
      from: {
        path: "^(packages|apps)/[^/]+/src/",
      },
      to: {
        dependencyTypes: ["npm-dev"],
      },
    },
  ],
  options: {
    doNotFollow: {
      path: "node_modules",
    },
    exclude: {
      path: "(^|/)(dist|coverage|\\.turbo)(/|$)|^(tests?|scripts|evals)/|^(packages|apps)/[^/]+/(tests?|scripts)(/|$)|\\.d\\.ts$",
    },
    tsConfig: {
      fileName: "tsconfig.base.json",
    },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "bun", "node", "default", "types"],
      extensions: [".ts", ".tsx", ".mjs", ".js", ".jsx", ".json"],
    },
    reporterOptions: {
      archi: {
        collapsePattern: "^(packages|apps)/[^/]+/src",
      },
    },
  },
};
