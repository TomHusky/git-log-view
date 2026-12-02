// Conflicts 标签页和合并编辑器共用的 webview HTML 外壳。

import * as vscode from "vscode";

/** 两个冲突相关的标签页共用的 HTML 外壳 */
export function webviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, script: string, styles: string[], inlineStyles = false): string {
  const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
  const src = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", `${script}.js`));
  const links = styles.map((s) => `<link href="${webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", s))}" rel="stylesheet">`).join("\n");
  // CodeMirror 运行时会生成样式：合并编辑器允许内联样式
  const styleSrc = inlineStyles ? `${webview.cspSource} 'unsafe-inline'` : webview.cspSource;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${styleSrc}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="csp-nonce" content="${nonce}">
${links}
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${src}"></script>
</body>
</html>`;
}
