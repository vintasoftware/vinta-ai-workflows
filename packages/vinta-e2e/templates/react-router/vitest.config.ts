import { defineConfig } from "vitest/config";

// Unit tests run without the React Router plugin, which only the app's own build needs.
export default defineConfig({
  test: { include: ["app/**/*.test.ts", "app/**/*.test.tsx"] },
});
