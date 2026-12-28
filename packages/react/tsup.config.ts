import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    chat: "src/chat.ts",
    threads: "src/threads.ts",
    testing: "src/testing.tsx",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  external: ["react"],
  banner: {
    js: '"use client";',
  },
});
