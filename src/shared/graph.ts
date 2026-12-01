// 分支图泳道布局。按 git log 的输出顺序（子提交在前）逐条喂入，增量算出每一行要画的线。
//
// 坐标约定：x 是泳道序号；y 取 0（行顶）/ 0.5（节点所在的行中线）/ 1（行底）。
// 每条泳道记着「下一个会落在这条道上的提交」。泳道在节点之外从不横移，
// 所以相邻两行在行边界上的端点总能对齐，分页追加时也只需保留泳道状态。

export interface Seg {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** 颜色序号，由渲染端对调色板取模 */
  c: number;
}

export interface GraphRow {
  /** 节点所在泳道 */
  col: number;
  /** 节点颜色序号 */
  color: number;
  segs: Seg[];
  /** 本行用到的泳道数（决定图的宽度） */
  width: number;
}

export class GraphBuilder {
  private lanes: (string | null)[] = [];
  private colors: number[] = [];
  private nextColor = 0;

  add(hash: string, parents: readonly string[]): GraphRow {
    const lanes = this.lanes;
    const colors = this.colors;
    const segs: Seg[] = [];

    // 1. 行的上半段：等着本提交的泳道汇入节点，其余泳道直接穿过。
    const incoming: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      const h = lanes[i];
      if (h === null) continue;
      if (h === hash) incoming.push(i);
      else segs.push({ x1: i, y1: 0, x2: i, y2: 1, c: colors[i] });
    }

    let col: number;
    if (incoming.length > 0) {
      col = incoming[0];
      for (const i of incoming) {
        segs.push({ x1: i, y1: 0, x2: col, y2: 0.5, c: colors[i] });
        lanes[i] = null;
      }
    } else {
      // 没有道在等它：这是某个分支的顶端，开一条新道。
      col = this.firstFree();
      colors[col] = this.nextColor++;
    }
    const color = colors[col];

    // 2. 行的下半段：第一父提交沿用本道；其余父提交（合并进来的分支）
    //    若已有道在等它就连过去，否则开新道。
    if (parents.length > 0) {
      lanes[col] = parents[0];
      segs.push({ x1: col, y1: 0.5, x2: col, y2: 1, c: color });
      for (let p = 1; p < parents.length; p++) {
        const parent = parents[p];
        let j = lanes.indexOf(parent);
        if (j === -1) {
          j = this.firstFree();
          lanes[j] = parent;
          colors[j] = this.nextColor++;
        }
        segs.push({ x1: col, y1: 0.5, x2: j, y2: 1, c: colors[j] });
      }
    } else {
      lanes[col] = null;
    }

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
      colors.pop();
    }

    let width = col + 1;
    for (const s of segs) width = Math.max(width, s.x1 + 1, s.x2 + 1);
    return { col, color, segs, width };
  }

  private firstFree(): number {
    const i = this.lanes.indexOf(null);
    if (i !== -1) return i;
    this.lanes.push(null);
    this.colors.push(0);
    return this.lanes.length - 1;
  }
}
