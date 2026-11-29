import { defineConfig } from "vite";

// The browser editor lives in src/web; the Node server serves the built files from dist/web
// (index.html for GET / and GET /open, assets under /assets/).
export default defineConfig({
  root: "src/web",
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true,
  },
});
