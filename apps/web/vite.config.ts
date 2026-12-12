import { markdown } from "effect/ui/html/MarkdownVite";
import { defineConfig } from "vite-plus";

export default defineConfig({
  // The Privacy Policy and the Terms are Markdown, compiled at build time.
  plugins: [markdown()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {},
});
