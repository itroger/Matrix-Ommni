import solidPlugin from "@opentui/solid/bun-plugin";

const result = await Bun.build({
  entrypoints: ["./src/index.tsx"],
  target: "bun",
  compile: {
    outfile: "./dist/matrix-agent",
  },
  plugins: [solidPlugin],
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

console.log("✓ Compiled standalone binary: dist/matrix-agent");
