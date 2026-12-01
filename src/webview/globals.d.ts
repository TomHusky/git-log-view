// esbuild 的 define 注入：开发 / 测试构建为 true，生产构建（--production）为 false。
// 用来把端到端测试用的钩子（runTest / report 等）从发布的安装包里去掉。
declare const __TEST__: boolean;
