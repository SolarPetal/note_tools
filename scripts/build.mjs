/**
 * 构建脚本。
 *
 * 三个产物各有各的模块格式，不能混：
 *   - main    ESM，Node 平台，electron 保持 external（它由运行时注入）
 *   - preload CJS，`.cjs` 扩展名（package.json 是 type:module，不改扩展名会被当 ESM 加载失败）
 *   - renderer ESM，浏览器平台
 *
 * 用法: node scripts/build.mjs [--watch]
 */

import * as esbuild from "esbuild";
import { watch as watchFiles } from "node:fs";
import { promises as fs } from "node:fs";
import * as path from "node:path";

const watch = process.argv.includes("--watch");
const outdir = "dist";
const staticSourceDir = path.resolve("src/renderer");
const staticOutputDir = path.resolve(outdir, "renderer");
const staticFiles = ["index.html", "styles.css"];
const staticDebounceMs = 75;

/**
 * 源码里的相对 import 带 `.js` 后缀（NodeNext 的要求），但盘上是 `.ts`。
 * esbuild 不做这层映射，得自己接一下。
 */
const tsResolve = {
  name: "ts-resolve",
  setup(build) {
    build.onResolve({ filter: /^\.{1,2}\/.*\.js$/ }, async (args) => {
      const base = path.resolve(args.resolveDir, args.path);
      const candidate = base.replace(/\.js$/, ".ts");
      try {
        await fs.access(candidate);
        return { path: candidate };
      } catch {
        return null; // 真是 .js 文件就交回给 esbuild 默认解析
      }
    });
  },
};

const common = {
  bundle: true,
  sourcemap: true,
  logLevel: "info",
  plugins: [tsResolve],
};

const targets = [
  {
    ...common,
    entryPoints: ["src/main/index.ts"],
    outfile: `${outdir}/main.js`,
    platform: "node",
    format: "esm",
    target: "node22",
    // electron 由运行时提供；xmldom/jszip 走 node_modules，不打进包省得踩到它们的动态 require
    external: ["electron", "@xmldom/xmldom", "jszip", "@anthropic-ai/sdk"],
  },
  {
    ...common,
    entryPoints: ["src/preload/index.ts"],
    outfile: `${outdir}/preload.cjs`,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
  },
  {
    ...common,
    entryPoints: ["src/renderer/app.ts"],
    outfile: `${outdir}/renderer/app.js`,
    platform: "browser",
    format: "esm",
    target: "chrome120",
  },
];

async function cleanOutput() {
  await fs.rm(outdir, { recursive: true, force: true });
}

async function syncStaticFile(file) {
  const source = path.join(staticSourceDir, file);
  const destination = path.join(staticOutputDir, file);
  try {
    await fs.copyFile(source, destination);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await fs.rm(destination, { force: true });
  }
}

async function syncStatic() {
  await fs.mkdir(staticOutputDir, { recursive: true });
  await Promise.all(staticFiles.map((file) => syncStaticFile(file)));
}

async function runWatch() {
  const contexts = [];
  let staticWatcher = null;
  let staticTimer = null;
  let closing = false;

  const close = async (exitCode) => {
    if (closing) return;
    closing = true;
    if (staticTimer) clearTimeout(staticTimer);
    staticWatcher?.close();
    await Promise.allSettled(contexts.map((context) => context.dispose()));
    if (exitCode !== undefined) process.exit(exitCode);
  };

  const scheduleStaticSync = () => {
    if (staticTimer) clearTimeout(staticTimer);
    staticTimer = setTimeout(() => {
      staticTimer = null;
      void syncStatic().catch((error) => {
        console.error("static asset sync failed", error);
        void close(1);
      });
    }, staticDebounceMs);
  };

  try {
    for (const target of targets) {
      const context = await esbuild.context(target);
      contexts.push(context);
      await context.watch();
    }
    await syncStatic();

    staticWatcher = watchFiles(staticSourceDir, (_eventType, filename) => {
      if (filename && !staticFiles.includes(filename.toString())) return;
      scheduleStaticSync();
    });
    staticWatcher.on("error", (error) => {
      console.error("static asset watcher failed", error);
      void close(1);
    });

    process.once("SIGINT", () => void close(130));
    process.once("SIGTERM", () => void close(143));
    console.log("watching…");
  } catch (error) {
    await close();
    throw error;
  }
}

await cleanOutput();
if (watch) {
  await runWatch();
} else {
  await Promise.all(targets.map((target) => esbuild.build(target)));
  await syncStatic();
  console.log("build ok →", outdir);
}
