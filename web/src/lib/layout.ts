import type { Element, Relationship } from '../types';
import { NODE_W, NODE_H, PAD, CHILD_MIN_X, CHILD_MIN_Y, byParentMap } from './geometry';

// 间距：主轴（层与层之间）留够连线转弯的空间，交叉轴（同层节点之间）紧凑些
const GAP_MAIN_RIGHT = 130; // 左右布局：列间距
const GAP_MAIN_DOWN = 84; // 上下布局：行间距
const GAP_CROSS = 46; // 同层节点间距

type Size = { w: number; h: number };

interface LayeredEdge { s: number; t: number }

// 对一组兄弟节点做分层布局（Sugiyama 思路的简化版）：
// 1) 先去掉成环的回边（A→B 又 B→A 时只按一个方向分层，另一条线画弧绕开）
// 2) 按最长路径分层，层内用重心法排序减少交叉
// 3) 坐标阶段把每个节点往邻居的平均位置靠，减少斜线和长线
// direction: 'right' 自左向右分层（C4 图默认读法）；'down' 自上而下
function layered(nodes: number[], edges: LayeredEdge[], sizes: Map<number, Size>, direction: 'down' | 'right'): Map<number, { x: number; y: number }> {
  const n = nodes.length;
  const pos = new Map<number, { x: number; y: number }>();
  if (!n) return pos;
  const idx = new Map<number, number>();
  nodes.forEach((id, i) => idx.set(id, i));

  // 去重、去自环
  const seen = new Set<string>();
  const raw: Array<[number, number]> = [];
  edges.forEach(({ s, t }) => {
    const si = idx.get(s);
    const ti = idx.get(t);
    if (si == null || ti == null || si === ti) return;
    const k = `${si}>${ti}`;
    if (seen.has(k)) return;
    seen.add(k);
    raw.push([si, ti]);
  });

  // 去回边：DFS 中指向祖先的边不参与分层（否则成环节点被一层层顶开，图拉成蛇形）
  const adjAll: number[][] = Array.from({ length: n }, () => []);
  raw.forEach(([s, t]) => adjAll[s].push(t));
  const state = new Array(n).fill(0); // 0未访 1在栈上 2完成
  const backEdge = new Set<string>();
  const dfs = (u: number) => {
    state[u] = 1;
    adjAll[u].forEach((v) => {
      if (state[v] === 1) backEdge.add(`${u}>${v}`);
      else if (state[v] === 0) dfs(v);
    });
    state[u] = 2;
  };
  for (let i = 0; i < n; i++) if (!state[i]) dfs(i);

  const adj: number[][] = Array.from({ length: n }, () => []);
  const radj: number[][] = Array.from({ length: n }, () => []);
  const indeg = new Array(n).fill(0);
  const degree = new Array(n).fill(0);
  raw.forEach(([s, t]) => {
    degree[s]++;
    degree[t]++;
    if (backEdge.has(`${s}>${t}`)) return;
    adj[s].push(t);
    radj[t].push(s);
    indeg[t]++;
  });

  // 拓扑序（去回边后是 DAG）
  const order: number[] = [];
  const dindeg = [...indeg];
  const q: number[] = [];
  for (let i = 0; i < n; i++) if (dindeg[i] === 0) q.push(i);
  while (q.length) {
    const u = q.shift()!;
    order.push(u);
    adj[u].forEach((v) => {
      if (--dindeg[v] === 0) q.push(v);
    });
  }
  const inOrder = new Set(order);
  nodes.forEach((_, i) => {
    if (!inOrder.has(i)) order.push(i);
  });

  // 分层：按最短路径（层 = min(前驱层)+1）。
  // 旧版用最长路径，一条链有几环就排几列，父框被拉得老宽、图缩成一条；
  // 架构图里同级模块本就是并列关系，紧凑分层更接近人手摆的样子。
  const layer = new Array(n).fill(Infinity);
  order.forEach((u) => {
    if (!radj[u].length) layer[u] = 0;
  });
  order.forEach((u) => {
    if (!isFinite(layer[u])) layer[u] = 0;
    adj[u].forEach((v) => {
      layer[v] = Math.min(layer[v], layer[u] + 1);
    });
  });
  let maxLayer = Math.max(0, ...layer);
  const hasIsolated = nodes.some((_, i) => degree[i] === 0);
  if (hasIsolated && n > 1) {
    maxLayer += 1;
    nodes.forEach((_, i) => {
      if (degree[i] === 0) layer[i] = maxLayer;
    });
  }
  const layers: number[][] = Array.from({ length: maxLayer + 1 }, () => []);
  order.forEach((u) => layers[layer[u]].push(u));

  // 层内排序：重心法（邻居在相邻层的平均位置），无邻居时保持当前相对顺序（稳定）
  const bary = (u: number, nbrs: number[][], targetLayer: number[]): number => {
    let sum = 0;
    let cnt = 0;
    (nbrs[u] || []).forEach((v) => {
      const p = targetLayer.indexOf(v);
      if (p >= 0) {
        sum += p;
        cnt++;
      }
    });
    return cnt ? sum / cnt : -1;
  };
  const sortLayer = (l: number, nbrs: number[][], target: number[]) => {
    const cur = layers[l];
    const key = new Map<number, number>();
    cur.forEach((u, i) => {
      const b = bary(u, nbrs, target);
      key.set(u, b >= 0 ? b : i);
    });
    layers[l] = cur
      .map((u, i) => ({ u, i, k: key.get(u)! }))
      .sort((a, b) => a.k - b.k || a.i - b.i)
      .map((x) => x.u);
  };
  for (let it = 0; it < 8; it++) {
    for (let l = 1; l <= maxLayer; l++) sortLayer(l, radj, layers[l - 1]);
    for (let l = maxLayer - 1; l >= 0; l--) sortLayer(l, adj, layers[l + 1]);
  }

  // 坐标：主轴按层推进，交叉轴先居中排开，再向邻居平均位置靠拢（几轮，防重叠）
  const mainSize = (id: number) => (direction === 'right' ? sizes.get(id)!.w : sizes.get(id)!.h);
  const crossSize = (id: number) => (direction === 'right' ? sizes.get(id)!.h : sizes.get(id)!.w);
  const gapMain = direction === 'right' ? GAP_MAIN_RIGHT : GAP_MAIN_DOWN;

  const mainCoord = new Array(n).fill(0);
  let cursor = 0;
  layers.forEach((l) => {
    const thick = Math.max(...l.map((u) => mainSize(nodes[u])), 0);
    l.forEach((u) => (mainCoord[u] = cursor));
    cursor += thick + gapMain;
  });

  const layerCrossLen = layers.map((l) =>
    l.reduce((sum, u) => sum + crossSize(nodes[u]), 0) + Math.max(0, l.length - 1) * GAP_CROSS,
  );
  const totalCross = Math.max(...layerCrossLen, 0);
  const crossCoord = new Array(n).fill(0);
  layers.forEach((l, li) => {
    let c = (totalCross - layerCrossLen[li]) / 2;
    l.forEach((u) => {
      crossCoord[u] = c;
      c += crossSize(nodes[u]) + GAP_CROSS;
    });
  });

  // 靠拢邻居：每轮按层把节点中心拉向邻居中心平均值，再扫一遍消除重叠
  const center = (u: number) => crossCoord[u] + crossSize(nodes[u]) / 2;
  for (let it = 0; it < 6; it++) {
    const sweep = it % 2 === 0 ? layers : [...layers].reverse();
    sweep.forEach((l) => {
      if (l.length < 1) return;
      const desired = l.map((u) => {
        const nbrs = [...radj[u], ...adj[u]];
        if (!nbrs.length) return center(u);
        return nbrs.reduce((sum, v) => sum + center(v), 0) / nbrs.length;
      });
      // 前向扫：不许压住前一个
      let floor = -Infinity;
      l.forEach((u, i) => {
        const half = crossSize(nodes[u]) / 2;
        const c = Math.max(desired[i], floor + half);
        crossCoord[u] = c - half;
        floor = c + half + GAP_CROSS;
      });
      // 后向扫：整体往回拉，避免被前向扫推得太远
      let ceil = Infinity;
      for (let i = l.length - 1; i >= 0; i--) {
        const u = l[i];
        const half = crossSize(nodes[u]) / 2;
        const c = Math.min(center(u), ceil - half);
        crossCoord[u] = c - half;
        ceil = c - half - GAP_CROSS;
      }
    });
  }
  // 归一化到交叉轴从 0 开始
  const minCross = Math.min(...nodes.map((_, i) => crossCoord[i]));
  nodes.forEach((id, i) => {
    const cross = crossCoord[i] - minCross;
    if (direction === 'right') pos.set(id, { x: mainCoord[i], y: cross });
    else pos.set(id, { x: cross, y: mainCoord[i] });
  });
  return pos;
}

// 生成可见元素的层次化布局（考虑父子包含 + 连线关系）
export function graphLayout(
  elements: Element[],
  relationships: Relationship[],
  visibleIds: Set<number>,
  expanded: Set<number>,
  direction: 'down' | 'right' = 'right',
): Map<number, { x: number; y: number }> {
  const byParent = byParentMap(elements);
  const relEdges = relationships
    .filter((r) => visibleIds.has(r.sourceId) && visibleIds.has(r.targetId))
    .map((r) => ({ s: r.sourceId, t: r.targetId })) as LayeredEdge[];

  const pos = new Map<number, { x: number; y: number }>();
  const sizes = new Map<number, Size>();
  const relChild = new Map<number, Map<number, { x: number; y: number }>>();

  const visibleChildIds = (id: number): number[] =>
    (expanded.has(id) ? byParent.get(id) || [] : [])
      .filter((k) => visibleIds.has(k.id))
      .map((k) => k.id);

  // 阶段一：从叶子向上算尺寸和子元素相对坐标
  function computeSizes(ids: number[]) {
    ids.forEach((id) => {
      const kidIds = visibleChildIds(id);
      if (kidIds.length) {
        computeSizes(kidIds);
        const kidSizes = new Map<number, Size>();
        kidIds.forEach((k) => kidSizes.set(k, sizes.get(k)!));
        const kidSet = new Set(kidIds);
        const sibEdges = relEdges.filter((e) => kidSet.has(e.s) && kidSet.has(e.t));
        const placed = layered(kidIds, sibEdges, kidSizes, direction);
        const rel = new Map<number, { x: number; y: number }>();
        let maxW = 0;
        let maxH = 0;
        kidIds.forEach((k) => {
          const rx = CHILD_MIN_X + placed.get(k)!.x;
          const ry = CHILD_MIN_Y + placed.get(k)!.y;
          rel.set(k, { x: rx, y: ry });
          maxW = Math.max(maxW, rx + kidSizes.get(k)!.w);
          maxH = Math.max(maxH, ry + kidSizes.get(k)!.h);
        });
        relChild.set(id, rel);
        sizes.set(id, { w: maxW + PAD, h: maxH + PAD });
      } else {
        sizes.set(id, { w: NODE_W, h: NODE_H });
      }
    });
  }

  // 阶段二：自顶向下放置为绝对坐标；子元素按相对坐标平移（不再对单个子元素重跑布局）
  function place(ids: number[], ox: number, oy: number) {
    const idSet = new Set(ids);
    const sibEdges = relEdges.filter((e) => idSet.has(e.s) && idSet.has(e.t));
    const placed = layered(ids, sibEdges, sizes, direction);
    ids.forEach((id) => {
      const p = placed.get(id)!;
      const absX = ox + p.x;
      const absY = oy + p.y;
      pos.set(id, { x: absX, y: absY });
      const rel = relChild.get(id);
      if (rel) {
        rel.forEach((rp, childId) => {
          const cx = absX + rp.x;
          const cy = absY + rp.y;
          pos.set(childId, { x: cx, y: cy });
          const grand = relChild.get(childId);
          if (grand) {
            grand.forEach((gp, gid) => placeGrand(gid, cx + gp.x, cy + gp.y));
          }
        });
      }
    });
  }
  function placeGrand(id: number, x: number, y: number) {
    pos.set(id, { x, y });
    const rel = relChild.get(id);
    if (rel) rel.forEach((rp, cid) => placeGrand(cid, x + rp.x, y + rp.y));
  }

  const roots = elements.filter((e) => e.parentId == null && visibleIds.has(e.id)).map((e) => e.id);
  if (roots.length) {
    computeSizes(roots);
    place(roots, 0, 0);
  }
  return pos;
}
