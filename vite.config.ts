import { configDefaults, defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    printWidth: 80,
    sortImports: { order: "asc" },
    // These files keep their own layout: what ghostrider writes, and the test
    // data and decision records, which must stay byte for byte.
    ignorePatterns: [
      ".github/ISSUE_TEMPLATE/**",
      ".grd/**",
      "CLAUDE.md",
      "LEARNING.md",
      "docs/adr/**",
      "testdata/**",
    ],
  },
  lint: {
    env: { builtin: true },
    categories: { correctness: "error" },
    plugins: [
      "eslint",
      "typescript",
      "unicorn",
      "node",
      "promise",
      "import",
      "oxc",
    ],
    ignorePatterns: ["dist/**"],
    options: { typeAware: true, typeCheck: true },
  },
  test: {
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ".runs/**"],
  },
  pack: {
    entry: ["src/index.ts"],
    format: ["esm", "cjs"],
    platform: "node",
    target: "node22",
    dts: true,
  },
});
