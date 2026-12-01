// 从 material-icon-theme（MIT，VS Code 里最流行的文件图标主题）里挑出常见开发类型的图标，
// 生成 src/webview/fileIconData.ts。只挑常用的，整包有 1256 个 SVG / 5MB，不能全塞进 webview。
//   node scripts/gen-file-icons.js
// 想加新类型：在下面的列表里加扩展名 / 文件名 / 目录名，重新运行，再 npm run build。

const fs = require("fs");
const path = require("path");

const pkgDir = path.join(__dirname, "..", "node_modules", "material-icon-theme");
const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "dist", "material-icons.json"), "utf8"));
const version = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version;

const EXTENSIONS = `java kt kts scala groovy gradle xml xsd xsl html htm xhtml css scss sass less styl js mjs cjs jsx ts mts cts tsx vue svelte astro
json jsonc json5 yml yaml toml ini properties conf cfg env md mdx markdown txt log csv tsv sql sh bash zsh fish bat cmd ps1
py pyi ipynb rb go rs c h cpp cc cxx hpp cs fs php swift m dart lua r pl ex exs erl hs clj proto graphql gql tf hcl
png jpg jpeg gif svg ico webp bmp avif pdf zip tar gz tgz rar 7z jar war ear class so dll exe lock map wasm sol
doc docx xls xlsx ppt pptx key pem crt cer jks p12 sqlite db diff patch http rest tpl ftl jsp ejs hbs pug vm`.split(/\s+/);

const FILENAMES = `package.json package-lock.json yarn.lock pnpm-lock.yaml pom.xml build.gradle build.gradle.kts settings.gradle gradlew
dockerfile docker-compose.yml docker-compose.yaml .dockerignore .gitignore .gitattributes .gitmodules readme.md readme license license.md
makefile cmakelists.txt tsconfig.json jsconfig.json .eslintrc .eslintrc.js .eslintrc.json .eslintignore .prettierrc .prettierignore
vite.config.ts vite.config.js webpack.config.js rollup.config.js babel.config.js .babelrc jest.config.js jest.config.ts
.env .env.local .env.example .editorconfig .npmrc .nvmrc application.yml application.yaml application.properties bootstrap.yml
changelog.md go.mod go.sum cargo.toml cargo.lock requirements.txt pyproject.toml pipfile setup.py gemfile .gitlab-ci.yml
jenkinsfile .travis.yml vercel.json nginx.conf tailwind.config.js tailwind.config.ts postcss.config.js .vscodeignore mvnw logback.xml log4j2.xml`.split(/\s+/);

const FOLDERS = `src source sources test tests __tests__ spec docs doc config configs conf scripts script lib libs dist build out target public static
assets images img icons fonts components pages views utils util helpers helper api apis services service controller controllers model models
dao mapper mappers entity entities dto vo middleware middlewares hooks types styles css scss js java kotlin resources main
node_modules .git .github .gitlab .vscode .idea migrations db database sql mock mocks vendor bin tmp temp logs log packages modules plugins
router routes store stores redux layout layouts templates template web client server app core common shared domain infra`.split(/\s+/);

// 按 IDEA 里同类文件图标的颜色重新上色（颜色是从 IDEA 深色主题的截图里取样的）：
// Java 橙褐、TS / React / Markdown 蓝、JSON 紫、Python 和纯文本灰。没列的保持 Material 原色。
const RECOLOR = {
  typescript: "#548cf4",
  react_ts: "#548af7",
  react: "#548af7",
  markdown: "#548af7",
  readme: "#548af7",
  json: "#b48cec",
  python: "#c4c5ca",
  document: "#c4c5ca",
};

// 自己画的图标（照 IDEA 画）。TS：Material 的 TS 图标把 "ts" 镂空在方块右下角，不居中；IDEA 是居中的 "TS"，这里照 IDEA 画
const CUSTOM = {
  // IDEA 的 Java 文件图标是细线描边的咖啡杯（杯身 + 右侧把手 + 托盘线）；Material 的是实心杯子，显得笨重
  java:
    '<svg viewBox="0 0 16 16"><g fill="none" stroke="#c77e55" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.6h7.6v4.1a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z"/><path d="M10.6 5.9h1.1a1.55 1.55 0 0 1 0 3.1h-1.1"/><path d="M2.4 13.6h9.4"/></g></svg>',
  typescript:
    '<svg viewBox="0 0 32 32"><rect width="28" height="28" x="2" y="2" fill="#548cf4" rx="3.5"/><g fill="none" stroke="#d9e4fb" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10.8h8.4M11.2 10.8V22"/><path d="M25 12.4c-.9-1.7-5.3-1.8-5.3 1.1 0 3 5.8 1.7 5.8 4.8 0 3.1-4.8 3.1-5.9 1.3"/></g></svg>',
};

const iconsDir = path.join(pkgDir, "icons");
const names = new Set();
const skipped = [];

function svgOf(name) {
  if (CUSTOM[name]) return CUSTOM[name];
  const file = path.join(iconsDir, `${name}.svg`);
  if (!fs.existsSync(file)) return null;
  let s = fs.readFileSync(file, "utf8").trim();
  // webview 的 CSP 不允许内联 style 属性，带 style 的图标不用
  if (/\sstyle=/.test(s) || /<style/.test(s)) {
    skipped.push(name);
    return null;
  }
  if (RECOLOR[name]) s = s.replace(/fill="#[0-9a-fA-F]{3,8}"/g, `fill="${RECOLOR[name]}"`);
  return s.replace(/\sxmlns="[^"]*"/, "").replace(/<!--[\s\S]*?-->/g, "").replace(/>\s+</g, "><");
}

function pick(name) {
  if (!name || names.has(name)) return !!name;
  if (!svgOf(name)) return false;
  names.add(name);
  return true;
}

const byExt = {};
const extSet = new Set(EXTENSIONS);
for (const ext of EXTENSIONS) {
  const icon = manifest.fileExtensions[ext] ?? manifest.languageIds[ext];
  if (icon && pick(icon)) byExt[ext] = icon;
}
// 组合扩展名：d.ts、test.ts、spec.js、config.js、stories.tsx …（最后一段在常用列表里的）
for (const [ext, icon] of Object.entries(manifest.fileExtensions)) {
  if (!ext.includes(".")) continue;
  if (!extSet.has(ext.slice(ext.lastIndexOf(".") + 1))) continue;
  if (icon === byExt[ext.slice(ext.lastIndexOf(".") + 1)]) continue;
  if (pick(icon)) byExt[ext] = icon;
}

const byName = {};
for (const n of FILENAMES) {
  const icon = manifest.fileNames[n];
  if (icon && pick(icon)) byName[n] = icon;
}

const byFolder = {};
for (const n of FOLDERS) {
  const icon = manifest.folderNames[n];
  if (icon && pick(icon)) {
    byFolder[n] = icon;
    const open = manifest.folderNamesExpanded[n];
    if (open && pick(open)) byFolder[`${n}:open`] = open;
  }
}
for (const n of [manifest.file, manifest.folder, manifest.folderExpanded]) pick(n);

const icons = {};
for (const n of [...names].sort()) icons[n] = svgOf(n);
const total = Object.values(icons).reduce((a, s) => a + s.length, 0);

const out = `// 由 scripts/gen-file-icons.js 生成，不要手改。
// 图标来自 material-icon-theme ${version}（MIT，https://github.com/material-extensions/vscode-material-icon-theme），许可见 THIRD_PARTY_NOTICES.md。

export const FILE_ICON_DEFAULT = ${JSON.stringify(manifest.file)};
export const FOLDER_ICON_DEFAULT = ${JSON.stringify(manifest.folder)};
export const FOLDER_ICON_OPEN = ${JSON.stringify(manifest.folderExpanded)};

/** 小写扩展名 -> 图标名（含 d.ts、test.ts 这类组合扩展名） */
export const ICON_BY_EXT: Record<string, string> = ${JSON.stringify(byExt)};

/** 小写文件名 -> 图标名（package.json、dockerfile …） */
export const ICON_BY_NAME: Record<string, string> = ${JSON.stringify(byName)};

/** 小写目录名 -> 图标名；末尾带 :open 的是展开状态 */
export const ICON_BY_FOLDER: Record<string, string> = ${JSON.stringify(byFolder)};

/** 图标名 -> SVG 源码（viewBox 32×32） */
export const ICON_SVG: Record<string, string> = ${JSON.stringify(icons, null, 0)};
`;
fs.writeFileSync(path.join(__dirname, "..", "src", "webview", "fileIconData.ts"), out);
console.log(`material-icon-theme ${version}：${names.size} 个图标（${(total / 1024).toFixed(0)} KB），扩展名 ${Object.keys(byExt).length}、文件名 ${Object.keys(byName).length}、目录名 ${Object.keys(byFolder).length}`);
if (skipped.length) console.log("跳过（带内联 style）：", skipped.join(", "));
