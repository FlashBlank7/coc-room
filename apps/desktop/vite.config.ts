import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";
import { fileURLToPath, URL } from "node:url";
import { localAiBridgePlugin } from "./dev/local-ai-bridge";

const developmentPort = parseDevelopmentPort(process.env.COC_ROOM_WEB_PORT);
const developmentOrigin = `http://127.0.0.1:${developmentPort}`;
const localAiBridgeEnabled = parseLocalAiBridgeEnabled(process.env.COC_ROOM_LOCAL_AI_BRIDGE);
const tunnelHostEnabled = parseOptionalToggle("COC_ROOM_TUNNEL_HOST", process.env.COC_ROOM_TUNNEL_HOST);
const tunnelHmrWssEnabled = parseOptionalToggle("COC_ROOM_TUNNEL_HMR_WSS", process.env.COC_ROOM_TUNNEL_HMR_WSS);
if ((tunnelHostEnabled || tunnelHmrWssEnabled) && localAiBridgeEnabled) {
  throw new Error("COC_ROOM_TUNNEL_HOST / COC_ROOM_TUNNEL_HMR_WSS require COC_ROOM_LOCAL_AI_BRIDGE=disabled");
}

export default defineConfig(({ mode }) => ({
  // Keeper and player are separate Vite processes. Their optimized dependency
  // caches must not overwrite one another during simultaneous cold starts.
  cacheDir: fileURLToPath(new URL(`../../.tmp/vite-${developmentPort}`, import.meta.url)),
  plugins: [
    react(),
    offlinePdfResources(),
    ...(localAiBridgeEnabled && mode !== "trial"
      ? [localAiBridgePlugin({
          workspaceRoot: fileURLToPath(new URL("../..", import.meta.url)),
          expectedOrigin: developmentOrigin,
        })]
      : []),
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // Web-first development reads the workspace source directly. Protocol
      // edits therefore participate in Vite HMR instead of waiting for a
      // possibly stale package dist build.
      "@coc-room/protocol": fileURLToPath(new URL("../../packages/protocol/src/index.ts", import.meta.url)),
    },
  },
  clearScreen: false,
  server: {
    cors: false,
    host: "127.0.0.1",
    port: developmentPort,
    strictPort: true,
    ...(tunnelHostEnabled ? { allowedHosts: true as const } : {}),
    ...(tunnelHmrWssEnabled ? { hmr: { clientPort: 443, protocol: "wss" as const } } : {}),
    // Native build artifacts contain tens of thousands of files; scanning them
    // in both browser processes delays even HTML requests. Tauri watches its
    // native sources separately.
    watch: {
      ignored: ["**/src-tauri/**", "**/dist/**", "**/.tmp/**", "**/qa/**", "**/*.test.ts", "**/*.test.tsx"],
    },
  },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    // 使用明确的 JavaScript 后缀，让桌面端的静态资源处理器按脚本 MIME 返回模块 worker。
    rollupOptions: {
      output: {
        assetFileNames: asset => asset.name === "pdf.worker.min.mjs"
          ? "assets/pdf.worker-[hash].js" : "assets/[name]-[hash][extname]",
      },
    },
    target: process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari13",
    minify: process.env.TAURI_ENV_DEBUG ? false : "esbuild",
    sourcemap: Boolean(process.env.TAURI_ENV_DEBUG),
  },
  test: {
    setupFiles: "./src/test/setup.ts",
  },
}));

// PDF.js 按原文件名请求 CMap 和标准字体。开发服务器与离线包共用同一份白名单。
function offlinePdfResources(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const files = new Map<string, string>();
  for (const dir of ["cmaps", "standard_fonts"]) {
    for (const name of readdirSync(join(root, dir))) {
      files.set(`pdfjs/${dir}/${name}`, join(root, dir, name));
    }
  }
  return {
    name: "offline-pdf-resources",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const file = files.get(request.url?.slice(1) ?? "");
        if (!file) return next();
        response.setHeader("Content-Type", "application/octet-stream");
        response.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [fileName, file] of files) {
        this.emitFile({ type: "asset", fileName, source: readFileSync(file) });
      }
    },
  };
}

function parseDevelopmentPort(candidate: string | undefined): number {
  if (candidate === undefined) return 1420;
  const port = Number(candidate);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("COC_ROOM_WEB_PORT must be an integer between 1 and 65535");
  }
  return port;
}

function parseLocalAiBridgeEnabled(candidate: string | undefined): boolean {
  if (candidate === undefined || candidate === "enabled") return true;
  if (candidate === "disabled") return false;
  throw new Error("COC_ROOM_LOCAL_AI_BRIDGE must be either enabled or disabled");
}

function parseOptionalToggle(name: string, candidate: string | undefined): boolean {
  if (candidate === undefined || candidate === "disabled") return false;
  if (candidate === "enabled") return true;
  throw new Error(`${name} must be either enabled or disabled`);
}
