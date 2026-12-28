import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: { index: "src/index.ts" },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    clean: false,
    treeshake: true,
    target: "es2022",
    external: [
      "@chathouse/shared",
      "@chathouse/shared/internal",
      "@bufbuild/protobuf",
    ],
  },
  {
    entry: { internal: "src/internal.ts" },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    clean: false,
    treeshake: true,
    target: "es2022",
    external: [
      "@chathouse/shared",
      "@chathouse/shared/internal",
      "@bufbuild/protobuf",
    ],
  },
]);
