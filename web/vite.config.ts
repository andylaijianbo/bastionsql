import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    restoreMocks: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          const pkg = id.replaceAll("\\", "/").split("node_modules/").pop() ?? "";
          if (pkg.startsWith("@codemirror/") || pkg.startsWith("@lezer/")) return "vendor-codemirror";
          if (pkg.startsWith("lucide-react")) return "vendor-icons";
          if (pkg.startsWith("@radix-ui/") || pkg.startsWith("@floating-ui/") || pkg.startsWith("class-variance-authority") || pkg.startsWith("clsx") || pkg.startsWith("tailwind-merge") || pkg.startsWith("@radix-ui")) return "vendor-ui";
          if (pkg.startsWith("@tanstack/")) return "vendor-query";
          if (pkg.startsWith("i18next") || pkg.startsWith("react-i18next") || pkg.startsWith("html-parse-stringify")) return "vendor-i18n";
          if (pkg.startsWith("react-dom") || pkg.startsWith("scheduler") || pkg === "react" || pkg.startsWith("react/") || pkg.startsWith("react-is")) return "vendor-react";
          return "vendor";
        },
      },
    },
  },
});
