import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  clean: true,
  sourcemap: true,
  dts: true,
  deps: { neverBundle: [/^@earendil-works\/pi-/] },
});
