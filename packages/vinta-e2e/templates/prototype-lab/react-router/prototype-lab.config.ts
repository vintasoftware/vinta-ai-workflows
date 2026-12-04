import path from "node:path";
import { defineConfig } from "vite";
import { prototypeLab } from "vinta-prototype-lab/vite";

export default defineConfig({
  plugins: [
    prototypeLab({
      css: "./app/app.css",
      storybook: false,
      tabs: "./prototype-lab.tabs.tsx",
    }),
  ],
  resolve: { alias: { "~": path.resolve(import.meta.dirname, "app") } },
});
