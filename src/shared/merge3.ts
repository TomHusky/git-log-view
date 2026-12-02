// 三方合并的比较（合并编辑器用）：共同祖先 base、你的 ours、他们的 theirs 三份文本按行比较，
// 切成一块一块的改动——只有你改了（L）、只有他们改了（R）、两边改得一模一样（B）、两边都改了（C，冲突）。
// 和 git 一样：两边的改动重叠或紧挨着就算冲突；冲突里两边改的其实是不同的行时标记为「简单冲突」，
// 魔法棒可以一键两边都保留（combined 就是两边都保留后的内容）。
// 纯函数，不依赖 vscode / DOM：宿主、网页和单元测试共用。

/** base 的 [baseStart, baseEnd) 行变成了另一边的 [start, end) 行 */
export interface Hunk {
  baseStart: number;
  baseEnd: number;
  start: number;
  end: number;
}

export type ChunkKind = "L" | "R" | "B" | "C";

export interface Chunk {
  kind: ChunkKind;
  /** 各自文本里的行范围 [起, 止)，从 0 开始 */
  base: [number, number];
  ours: [number, number];
  theirs: [number, number];
  /** 冲突里两边改的是不同的行（只对 C） */
  simple?: boolean;
  /** 简单冲突两边都保留后的行（只对 C 且 simple） */
  combined?: string[];
}

/** 比较的方式：空白怎么算 */
export type Whitespace = "none" | "trim" | "all";

export function lineKey(ws: Whitespace): (s: string) => string {
  if (ws === "trim") return (s) => s.trim();
  if (ws === "all") return (s) => s.replace(/\s+/g, "");
  return (s) => s;
}

/** 差异太大时不再细算，整段当成一块改动（几万行完全不同的文件也不会卡住） */
const MAX_EDITS = 4000;

/** Myers 差异算法（先去掉相同的头尾），返回 a → b 的改动块 */
export function diffLines(a: readonly string[], b: readonly string[]): Hunk[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const N = A.length;
  const M = B.length;
  if (!N && !M) return [];
  const whole: Hunk[] = [{ baseStart: pre, baseEnd: pre + N, start: pre, end: pre + M }];
  if (!N || !M) return whole;

  const max = N + M;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= N && y >= M) {
        found = d;
        break;
      }
    }
    // 第 d 步之后 k ∈ [-d, d] 的值，存在下标 k + d + 1
    trace.push(v.slice(off - d - 1, off + d + 2));
    if (found >= 0) break;
    if (d >= MAX_EDITS) return whole;
  }

  // 倒着走回去，收集相同的行
  const matches: [number, number][] = [];
  let x = N;
  let y = M;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1];
    const at = (k: number): number => prev[k + d];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    const sx = prevK === k + 1 ? prevX : prevX + 1;
    const sy = prevK === k + 1 ? prevY + 1 : prevY;
    while (x > sx && y > sy) matches.push([--x, --y]);
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) matches.push([--x, --y]);
  matches.reverse();

  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  for (const [mi, mj] of matches) {
    if (mi > i || mj > j) hunks.push({ baseStart: pre + i, baseEnd: pre + mi, start: pre + j, end: pre + mj });
    i = mi + 1;
    j = mj + 1;
  }
  if (i < N || j < M) hunks.push({ baseStart: pre + i, baseEnd: pre + N, start: pre + j, end: pre + M });
  return compact(a, b, hunks);
}

/**
 * 纯插入 / 纯删除的块尽量往上滑，滑到和上一块挨着就合成一块（git 也这么做）。
 * 比如在空行前面插入「import X; + 空行」，Myers 可能给出两处各插一行，滑动后是一整块。
 */
function compact(a: readonly string[], b: readonly string[], hunks: Hunk[]): Hunk[] {
  const out: Hunk[] = [];
  for (const h0 of hunks) {
    const h = { ...h0 };
    const ins = h.baseStart === h.baseEnd;
    const del = h.start === h.end;
    const prev = out[out.length - 1];
    if (ins !== del) {
      const minBase = prev ? prev.baseEnd : 0;
      const minB = prev ? prev.end : 0;
      while (h.baseStart > minBase && h.start > minB) {
        if (ins ? b[h.end - 1] !== b[h.start - 1] : a[h.baseEnd - 1] !== a[h.baseStart - 1]) break;
        h.baseStart--;
        h.baseEnd--;
        h.start--;
        h.end--;
      }
    }
    if (prev && prev.baseEnd === h.baseStart && prev.end === h.start) {
      prev.baseEnd = h.baseEnd;
      prev.end = h.end;
    } else out.push(h);
  }
  return out;
}

/** 两块改动在 base 里是否真的重叠（紧挨着不算；同一位置的两处插入算） */
function overlaps(a: Hunk, b: Hunk): boolean {
  const ae = a.baseStart === a.baseEnd;
  const be = b.baseStart === b.baseEnd;
  if (!ae && !be) return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
  if (ae && be) return a.baseStart === b.baseStart;
  const [p, h] = ae ? [a.baseStart, b] : [b.baseStart, a];
  return h.baseStart < p && p < h.baseEnd;
}

type SideHunk = Hunk & { side: "o" | "t" };

export function merge3(base: readonly string[], ours: readonly string[], theirs: readonly string[], ws: Whitespace = "none"): Chunk[] {
  const key = lineKey(ws);
  const kb = base.map(key);
  const ho: SideHunk[] = diffLines(kb, ours.map(key)).map((h) => ({ ...h, side: "o" }));
  const ht: SideHunk[] = diffLines(kb, theirs.map(key)).map((h) => ({ ...h, side: "t" }));
  const all = [...ho, ...ht].sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd);
  const grow = (hs: SideHunk[]): number => hs.reduce((n, h) => n + (h.end - h.start) - (h.baseEnd - h.baseStart), 0);

  const chunks: Chunk[] = [];
  let dO = 0;
  let dT = 0;
  let i = 0;
  while (i < all.length) {
    const grp = [all[i]];
    const gs = all[i].baseStart;
    let ge = all[i].baseEnd;
    i++;
    // 和 git 一样：重叠或紧挨着的改动连成一块
    while (i < all.length && all[i].baseStart <= ge) {
      ge = Math.max(ge, all[i].baseEnd);
      grp.push(all[i++]);
    }
    const go = grp.filter((h) => h.side === "o");
    const gt = grp.filter((h) => h.side === "t");
    const oursR: [number, number] = [gs + dO, ge + dO + grow(go)];
    const theirsR: [number, number] = [gs + dT, ge + dT + grow(gt)];
    dO += grow(go);
    dT += grow(gt);
    let kind: ChunkKind;
    if (!gt.length) kind = "L";
    else if (!go.length) kind = "R";
    else {
      const a = ours.slice(oursR[0], oursR[1]);
      const b = theirs.slice(theirsR[0], theirsR[1]);
      kind = a.length === b.length && a.every((l, n) => l === b[n]) ? "B" : "C";
    }
    const chunk: Chunk = { kind, base: [gs, ge], ours: oursR, theirs: theirsR };
    if (kind === "C") {
      chunk.simple = !go.some((a) => gt.some((b) => overlaps(a, b)));
      if (chunk.simple) {
        // 按在 base 里的位置依次放进两边的改动；同一位置插入的放在修改前面
        const order = [...grp].sort((a, b) => a.baseStart - b.baseStart || (a.baseEnd - a.baseStart) - (b.baseEnd - b.baseStart));
        const out: string[] = [];
        let pos = gs;
        for (const h of order) {
          out.push(...base.slice(pos, h.baseStart), ...(h.side === "o" ? ours : theirs).slice(h.start, h.end));
          pos = h.baseEnd;
        }
        out.push(...base.slice(pos, ge));
        chunk.combined = out;
      }
    }
    chunks.push(chunk);
  }
  return chunks;
}

/** 文本拆成行；记下换行符和末尾有没有换行，保存时还原 */
export function splitLines(text: string): { lines: string[]; eol: "\n" | "\r\n"; finalNewline: boolean } {
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const finalNewline = text.length > 0 && lines[lines.length - 1] === "";
  if (finalNewline || text.length === 0) lines.pop();
  return { lines, eol, finalNewline };
}
