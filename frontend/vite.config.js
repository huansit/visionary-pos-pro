import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";

function quarantineCashierArtifacts() {
  const releaseManifestPath = path.resolve("public", "downloads", "release.json");
  let approvedInstaller = "";
  try {
    approvedInstaller = path.basename(JSON.parse(fs.readFileSync(releaseManifestPath, "utf8")).installer || "");
  } catch {
    approvedInstaller = "VISIONPOS-Cashier_2.0.84_x64-setup.exe";
  }
  let downloadsDirectory = "";
  return {
    name: "quarantine-cashier-artifacts",
    configResolved(config) {
      downloadsDirectory = path.resolve(config.root, config.build.outDir, "downloads");
    },
    closeBundle() {
      if (!fs.existsSync(downloadsDirectory)) return;
      for (const name of fs.readdirSync(downloadsDirectory)) {
        const isCashierInstaller = /^VISIONPOS-(?:Cashier(?:_[\w.-]+)?(?:-setup)?|Setup(?:-[\w.-]+)?)\.exe(?:\.sig)?$/i.test(name);
        if (isCashierInstaller && name !== approvedInstaller) {
          fs.rmSync(path.join(downloadsDirectory, name), { force: true });
        }
      }
    }
  };
}

export default defineConfig({
  plugins: [react(), quarantineCashierArtifacts()],
  build: {
    rollupOptions: {
      input: {
        main: path.resolve("index.html"),
        admin: path.resolve("admin/index.html"),
        capeTownSupervisor: path.resolve("cape-town-supervisor/index.html"),
        capeTownCashier: path.resolve("cape-town-cashier/index.html"),
        boltFoodSipcity: path.resolve("bolt-food-sipcity.html"),
      },
      output: {
        manualChunks: {
          react: ["react", "react-dom", "react-dom/client"],
          scanner: ["@zxing/browser", "@zxing/library"],
          icons: ["lucide-react"]
        }
      }
    }
  },
  server: {
    port: 5173,
    strictPort: true
  }
});
