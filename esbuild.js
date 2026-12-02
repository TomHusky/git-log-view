const esbuild = require("esbuild");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");
const tests = process.argv.includes("--tests");

const logPlugin = {
  name: "log",
  setup(build) {
    const label = build.initialOptions.outfile || build.initialOptions.outdir || "build";
    build.onEnd((result) => {
      result.errors.forEach(({ text, location }) => {
        console.error(`✘ [ERROR] ${text}`);
        if (location) console.error(`    ${location.file}:${location.line}:${location.column}`);
      });
      console.log(`[build] ${label} (${result.errors.length} errors)`);
    });
  },
};

/** 扩展宿主（Node / CommonJS），vscode 由宿主提供。 */
const extensionConfig = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node18",
  outfile: "dist/extension.js",
  external: ["vscode"],
  sourcemap: !production,
  minify: production,
  plugins: [logPlugin],
};

/** webview（浏览器 / IIFE）。 */
const webviewConfig = {
  // Git Log 面板 -> dist/webview.js；左侧提交视图 -> dist/commit.js；Conflicts 标签页 -> dist/conflicts.js；三栏合并编辑器 -> dist/merge.js
  entryPoints: { webview: "src/webview/main.ts", commit: "src/webview/commit.ts", conflicts: "src/webview/conflicts.ts", merge: "src/webview/merge.ts" },
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  outdir: "dist",
  sourcemap: !production,
  minify: production,
  // 生产构建里 __TEST__ 为 false，webview 里的测试钩子会被当作死代码整段去掉
  define: { __TEST__: production ? "false" : "true" },
  plugins: [logPlugin],
};

/** 测试：单元测试 + 起真 VS Code 的 e2e。 */
const testConfig = {
  entryPoints: ["test/unit.test.ts", "test/runE2E.ts", "test/e2e.suite.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node18",
  outdir: "dist-test",
  external: ["vscode", "@vscode/test-electron"],
  sourcemap: true,
  plugins: [logPlugin],
};

async function main() {
  const configs = tests ? [testConfig] : [extensionConfig, webviewConfig];
  const ctxs = await Promise.all(configs.map((c) => esbuild.context(c)));
  if (watch) {
    await Promise.all(ctxs.map((c) => c.watch()));
    console.log("[build] watching...");
  } else {
    await Promise.all(ctxs.map((c) => c.rebuild()));
    await Promise.all(ctxs.map((c) => c.dispose()));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
