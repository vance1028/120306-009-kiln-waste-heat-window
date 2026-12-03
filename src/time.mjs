// 合成管路的逻辑时间与半开区间工具。
// 现场资料用整数节拍表示业务时刻，工序计时窗一律左闭右开 [start, end)。
// 核心引擎只接受数字时间；CLI/HTTP 层可把 ISO 字符串或数字归一成数字。

export function parseTimeValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') {
    const s = value.trim();
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    const ms = Date.parse(s);
    if (!Number.isNaN(ms)) return ms;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.getTime();
  throw new Error(`无法识别的业务时间: ${JSON.stringify(value)}`);
}

export function normalizeSpan(span, at, duration) {
  if (Array.isArray(span) && span.length === 2) {
    const [s, e] = span.map(parseTimeValue);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) {
      throw new Error(`时间区间无效: ${JSON.stringify(span)}`);
    }
    return [s, e];
  }
  if (at !== undefined && at !== null) {
    const s = parseTimeValue(at);
    const d = duration === undefined || duration === null ? 0 : parseTimeValue(duration);
    return [s, s + d];
  }
  return null;
}

export const ivLength = (iv) => (iv ? iv[1] - iv[0] : 0);

// 半开区间是否相交（端点相接不算重叠，如 [4,9) 与 [9,13) 不重叠）。
export function overlaps(a, b) {
  return !!a && !!b && a[0] < b[1] && b[0] < a[1];
}

export function intersect(a, b) {
  if (!overlaps(a, b)) return null;
  return [Math.max(a[0], b[0]), Math.min(a[1], b[1])];
}

export function clipInterval(iv, lo = -Infinity, hi = Infinity) {
  if (!iv) return null;
  const s = Math.max(iv[0], lo);
  const e = Math.min(iv[1], hi);
  return e > s ? [s, e] : null;
}

// 合并相交或首尾相接的区间（半开语义下相接即可并成连续区间）。
export function mergeIntervals(intervals) {
  const list = intervals
    .filter(Boolean)
    .map(([s, e]) => [Number(s), Number(e)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [];
  for (const iv of list) {
    const last = merged[merged.length - 1];
    if (last && iv[0] <= last[1]) {
      last[1] = Math.max(last[1], iv[1]);
    } else {
      merged.push([...iv]);
    }
  }
  return merged;
}

export function sumLength(intervals) {
  return intervals.reduce((acc, iv) => acc + ivLength(iv), 0);
}

// 用一组断点把 [start, end) 切成原子片，返回 [{start,end}]。
export function sliceByBreakpoints(start, end, breakpoints = []) {
  const cuts = [...new Set(breakpoints
    .map(Number)
    .filter((t) => Number.isFinite(t) && t > start && t < end))]
    .sort((a, b) => a - b);
  const slices = [];
  let cur = start;
  for (const cut of cuts) {
    slices.push([cur, cut]);
    cur = cut;
  }
  slices.push([cur, end]);
  return slices.filter(([s, e]) => e > s);
}

export function clampNumber(n, min, max) {
  return Math.min(max, Math.max(min, n));
}
