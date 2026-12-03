// 纯函数评估引擎：把事件流归一成现场事实，再按业务时刻重建
// “阀位 + 入口”双确认、连续保温/可中断累积、未知缺口与证实下限分流、
// 回流/断连/晚来采样解释、供方保留量与下次窗口。
// 不依赖任何 IO，便于单测与重放。
import {
  normalizeSpan,
  overlaps,
  intersect,
  mergeIntervals,
  sumLength,
  ivLength,
  sliceByBreakpoints,
} from './time.mjs';

export const MODE_CONTINUOUS = 'continuous';
export const MODE_INTERRUPTIBLE = 'interruptible';

export const CODE_QUALIFIED = 'qualified';
export const CODE_BELOW_MIN = 'below_min';
export const CODE_BACKFLOW = 'backflow';
export const CODE_UNKNOWN = 'unknown';
export const CODE_NO_VALVE = 'no_valve';
export const CODE_ROUTE_OTHER = 'route_other';
export const CODE_NO_SOURCE = 'no_source';
export const CODE_CONFLICT = 'conflict';

const GAP_CODES = new Set([
  CODE_UNKNOWN,
  CODE_NO_VALVE,
  CODE_ROUTE_OTHER,
  CODE_NO_SOURCE,
  CODE_CONFLICT,
]);
const HARD_CODES = new Set([CODE_BELOW_MIN, CODE_BACKFLOW]);

export const DEFAULT_GRACE = 3; // 短时间证据未知的默认节拍宽限（合成时间单位）

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// ---------------------------------------------------------------------------
// 事件 -> 事实
// ---------------------------------------------------------------------------

export function buildFacts(events, cutoff = null) {
  const facts = {
    applications: [],
    trials: [],
    supplies: [],
    schedules: [],
    valves: [],
    zones: [],
    inlets: [],
    materials: [],
    availabilities: [],
    devices: [],
    deliveries: [],
    batchMasters: [],
    actions: [],
    delivered: [],
    raw: [],
  };

  const visible = cutoff === null ? events : events.filter((e) => true); // cutoff 在取值处处理

  for (const e of visible) {
    const p = e.payload ?? {};
    const base = { seq: e.seq, receivedAt: e.ts, eventId: e.id };
    const at = p.at === undefined || p.at === null ? null : num(p.at, NaN);
    const afterCutoff = cutoff !== null && at !== null && Number.isFinite(at) && at > cutoff;

    switch (e.type) {
      case 'svc.application':
        facts.applications.push({ ...base, ...p });
        break;
      case 'svc.trial':
        if (!afterCutoff) facts.trials.push({ ...base, ...p, at });
        break;
      case 'obs.kiln-supply': {
        const iv = normalizeSpan(p.span, p.at, p.duration);
        const clipped = cutoff === null ? iv : iv ? clip(iv, cutoff) : null;
        if (clipped) {
          facts.supplies.push({
            ...base,
            id: p.obsId ?? e.id,
            trialId: p.trialId ?? null,
            furnace: p.furnace ?? 'K',
            start: clipped[0],
            end: clipped[1],
            at: p.at ?? clipped[0],
            units: num(p.units),
            boot: p.boot ?? null,
          });
        } else if (!p.span && !afterCutoff) {
          facts.supplies.push({ ...base, id: p.obsId ?? e.id, trialId: p.trialId ?? null, furnace: p.furnace ?? 'K', start: at, end: at, at, units: num(p.units), boot: p.boot ?? null });
        }
        break;
      }
      case 'obs.schedule':
        if (!afterCutoff) {
          facts.schedules.push({ ...base, id: p.obsId ?? e.id, at, kind: p.kind ?? 'plan', furnace: p.furnace ?? 'K', units: num(p.units) });
        }
        break;
      case 'obs.valve':
        if (!afterCutoff) {
          facts.valves.push({
            ...base,
            id: p.obsId ?? e.id,
            valveId: p.valveId ?? 'V-MAIN',
            box: p.box,
            at,
            kind: p.kind === 'applied' ? 'applied' : 'accepted',
            boot: p.boot ?? null,
          });
        }
        break;
      case 'obs.zone': {
        const iv = normalizeSpan(p.span);
        const clipped = cutoff === null ? iv : iv ? clip(iv, cutoff) : null;
        if (clipped) facts.zones.push({ ...base, id: p.obsId ?? e.id, group: p.group ?? 'P', boot: p.boot ?? null, start: clipped[0], end: clipped[1], units: num(p.units) });
        break;
      }
      case 'obs.inlet': {
        const iv = normalizeSpan(p.span);
        const clipped = cutoff === null ? iv : iv ? clip(iv, cutoff) : null;
        if (clipped) {
          facts.inlets.push({
            ...base,
            id: p.obsId ?? e.id,
            box: p.box,
            boot: p.boot ?? null,
            start: clipped[0],
            end: clipped[1],
            direction: p.direction === 'out' ? 'out' : 'in',
            units: num(p.units),
            source: p.source === 'independent' || p.source === 'waste' ? p.source : null,
          });
        }
        break;
      }
      case 'obs.material':
        if (!afterCutoff) facts.materials.push({ ...base, id: p.obsId ?? e.id, batch: p.batch, kind: p.kind ?? 'loaded', at });
        break;
      case 'obs.availability':
        facts.availabilities.push({ ...base, id: p.obsId ?? e.id, box: p.box, allowed: Array.isArray(p.allowed) ? p.allowed : [p.allowed].filter(Boolean), units: num(p.units), local: p.local !== false });
        break;
      case 'obs.device':
        if (!afterCutoff) facts.devices.push({ ...base, id: p.obsId ?? e.id, device: p.device ?? p.boot ?? 'unknown', boot: p.boot ?? null, status: p.status ?? 'online', at, reason: p.reason ?? null });
        break;
      case 'obs.delivery':
        if (!afterCutoff) facts.deliveries.push({ ...base, id: p.obsId ?? e.id, batch: p.batch, stage: p.stage, kind: p.kind ?? 'recorded', at });
        break;
      case 'obs.batch':
        facts.batchMasters.push({ ...base, id: p.obsId ?? e.id, batchId: p.batchId ?? p.id, box: p.box, mode: p.mode ?? MODE_INTERRUPTIBLE, minimum: num(p.minimum), state: p.state ?? 'registered' });
        break;
      case 'svc.delivered':
        facts.delivered.push({ ...base, ...p });
        break;
      default:
        if (e.type.startsWith('svc.')) {
          const actionAt = p.at === undefined || p.at === null ? null : num(p.at, NaN);
          if (cutoff !== null && actionAt !== null && Number.isFinite(actionAt) && actionAt > cutoff) break;
          facts.actions.push({ ...base, type: e.type, serviceId: p.serviceId ?? e.id, ...p });
        } else facts.raw.push({ ...base, type: e.type, payload: p });
    }
  }

  facts.valves.sort((a, b) => (a.at - b.at) || (a.seq - b.seq));
  facts.inlets.sort((a, b) => (a.start - b.start) || (a.seq - b.seq));
  facts.zones.sort((a, b) => (a.start - b.start) || (a.seq - b.seq));
  return facts;
}

function clip(iv, cutoff) {
  const end = Math.min(iv[1], cutoff);
  return end > iv[0] ? [iv[0], end] : null;
}

// ---------------------------------------------------------------------------
// 批次工艺画像
// ---------------------------------------------------------------------------

export function resolveBatches(facts) {
  const map = new Map();
  const ensure = (batchId) => {
    if (!map.has(batchId)) {
      map.set(batchId, { batchId, box: null, mode: MODE_INTERRUPTIBLE, minimum: 0, state: 'registered', profile: [], source: [] });
    }
    return map.get(batchId);
  };

  for (const m of facts.batchMasters) {
    const b = ensure(m.batchId);
    b.box = b.box ?? m.box;
    b.mode = m.mode;
    b.minimum = m.minimum;
    b.state = m.state;
    b.source.push(`master:${m.id}`);
    if (!b.profile.length) {
      const key = m.mode === MODE_CONTINUOUS ? 'holding' : 'preheat';
      b.profile = [{ key, mode: m.mode, minimum: m.minimum, required: null }];
    }
  }

  for (const a of facts.applications) {
    const batchId = a.batchId ?? a.applicationId;
    const b = ensure(batchId);
    b.box = a.box ?? b.box;
    b.mode = a.mode ?? b.mode;
    b.minimum = num(a.minimum, b.minimum);
    b.state = 'applied';
    b.source.push(`application:${a.serviceId ?? a.eventId}`);
    if (Array.isArray(a.profile) && a.profile.length) {
      b.profile = a.profile.map((s) => ({
        key: s.key,
        mode: s.mode ?? (s.key === 'preheat' ? MODE_INTERRUPTIBLE : MODE_CONTINUOUS),
        minimum: num(s.minimum, b.minimum),
        required: s.required === undefined || s.required === null ? null : num(s.required),
      }));
    } else {
      const key = a.stageKey ?? (b.mode === MODE_CONTINUOUS ? 'holding' : 'preheat');
      b.profile = [{ key, mode: b.mode, minimum: b.minimum, required: a.required ?? null }];
    }
    b.tenant = a.tenant ?? null;
  }

  return [...map.values()];
}

// ---------------------------------------------------------------------------
// 阀位 / 入口判定
// ---------------------------------------------------------------------------

// 业务时刻 t 之前（含 t，左闭）最近一次“现场确认 applied”的阀位；
// kind=accepted 只是命令受理回执，绝不作为阀位证据。
export function valveRouteAt(valves, t) {
  let current = null;
  for (const v of valves) {
    if (v.kind !== 'applied') continue;
    if (v.at === null || Number.isNaN(v.at)) continue;
    if (v.at <= t) current = v;
    else break;
  }
  return current;
}

function classifySlice({ box, stage, source, slice, facts }) {
  const t = slice[0];
  const minimum = stage.minimum;
  const valve = valveRouteAt(facts.valves, t);
  const covering = facts.inlets.filter((i) => i.box === box && overlaps(slice, [i.start, i.end]));
  const back = covering.filter((i) => i.direction === 'out');
  if (back.length) {
    return { code: CODE_BACKFLOW, at: t, valve, inlets: covering, witnesses: { valve, inlets: back } };
  }
  const forward = covering.filter((i) => i.direction === 'in');

  if (source === 'independent') {
    const avail = facts.availabilities.find(
      (a) => a.box === box && a.local && a.allowed.includes(stage.key),
    );
    if (!avail) {
      return { code: CODE_NO_SOURCE, at: t, valve, inlets: covering, witnesses: { valve, avail: null, inlets: forward } };
    }
    const independent = forward.filter((i) => i.source === 'independent');
    if (!independent.length) {
      return { code: CODE_UNKNOWN, at: t, valve, inlets: covering, witnesses: { valve, avail, inlets: forward } };
    }
    return levelDecision(minimum, t, valve, independent, covering, { avail });
  }

  // 共享管余热路线：必须阀位现场确认指向本箱。
  if (!valve || valve.box !== box) {
    return {
      code: valve ? CODE_ROUTE_OTHER : CODE_NO_VALVE,
      at: t,
      valve,
      inlets: covering,
      witnesses: { valve, inlets: forward },
    };
  }
  if (!forward.length) {
    return { code: CODE_UNKNOWN, at: t, valve, inlets: covering, witnesses: { valve, inlets: [] } };
  }
  return levelDecision(minimum, t, valve, forward, covering, {});
}

function levelDecision(minimum, t, valve, readings, allCovering, extra) {
  const ok = readings.filter((i) => i.units >= minimum);
  const low = readings.filter((i) => i.units < minimum);
  if (ok.length && low.length) {
    return { code: CODE_CONFLICT, at: t, valve, inlets: allCovering, witnesses: { valve, inlets: readings, ...extra } };
  }
  if (ok.length) {
    return { code: CODE_QUALIFIED, at: t, valve, inlets: allCovering, level: Math.max(...ok.map((i) => i.units)), witnesses: { valve, inlets: ok, ...extra } };
  }
  return { code: CODE_BELOW_MIN, at: t, valve, inlets: allCovering, level: Math.min(...low.map((i) => i.units)), witnesses: { valve, inlets: low, ...extra } };
}

// ---------------------------------------------------------------------------
// 接续标记（值班员动作 / 来件需求 / 物料开工）
// ---------------------------------------------------------------------------

function collectMarkers(facts, batch, stageKey, source) {
  // 服务办理动作是段边界的唯一权威来源（接续/独立预热/补做）。
  const actionMarkers = [];
  for (const a of facts.actions) {
    if (a.batchId !== batch.batchId) continue;
    if (a.type === 'svc.preheat') {
      if (stageKey === 'preheat' && source === 'independent') {
        actionMarkers.push({ serviceId: a.serviceId, linkedServiceId: a.linkedServiceId ?? null, at: a.at ?? a.seq, seq: a.seq, makeup: false, kind: 'preheat' });
      }
      continue;
    }
    if (a.type === 'svc.continue') {
      if (a.stageKey === stageKey && (a.source ?? 'waste') === source) {
        actionMarkers.push({ serviceId: a.serviceId, linkedServiceId: a.linkedServiceId ?? null, at: a.at ?? a.seq, seq: a.seq, makeup: false, kind: 'continue' });
      }
      continue;
    }
    if (a.type === 'svc.makeup') {
      if (a.stageKey === stageKey && (a.source ?? 'waste') === source) {
        actionMarkers.push({ serviceId: a.serviceId, linkedServiceId: a.linkedServiceId ?? null, at: a.at ?? a.seq, seq: a.seq, makeup: true, kind: 'makeup', reason: a.reason ?? null });
      }
    }
  }
  if (actionMarkers.length) return actionMarkers.sort((a, b) => (a.at - b.at) || (a.seq - b.seq));

  // 无服务动作时（如直接导入 inputs.json 的现场资料），用来件信号重建开工点：
  // 需求来件 / 实际物料 loaded / 批次 started 状态。
  const legacy = [];
  for (const d of facts.deliveries) {
    if (d.batch !== batch.batchId || d.stage !== stageKey) continue;
    if (d.kind === 'requested') {
      const avail = facts.availabilities.find((x) => x.box === batch.box && x.local && x.allowed.includes(stageKey));
      const inferredSource = avail ? 'independent' : 'waste';
      if (inferredSource === source) {
        legacy.push({ serviceId: `delivery:${d.id}`, linkedServiceId: null, at: d.at ?? d.seq, seq: d.seq, makeup: false, kind: 'delivery-request' });
      }
    }
  }
  if (stageKey === 'holding' && source === 'waste' && batch.mode === MODE_CONTINUOUS) {
    const loaded = facts.materials.filter((m) => m.batch === batch.batchId && m.kind === 'loaded').sort((x, y) => (x.at ?? 0) - (y.at ?? 0))[0];
    const started = batch.state === 'started';
    if (loaded || started) {
      legacy.push({
        serviceId: loaded ? `material:${loaded.id}` : `batch-state:${batch.batchId}`,
        linkedServiceId: null,
        at: loaded?.at ?? 0,
        seq: loaded?.seq ?? 0,
        makeup: false,
        kind: 'material-loaded',
      });
    }
  }
  return legacy.sort((a, b) => (a.at - b.at) || (a.seq - b.seq));
}

// ---------------------------------------------------------------------------
// 段账本
// ---------------------------------------------------------------------------

function qualifiedWitnessRefs(slices) {
  const map = new Map();
  for (const s of slices) {
    for (const i of s.eval?.witnesses?.inlets ?? []) {
      if (!map.has(i.id)) map.set(i.id, { kind: 'inlet', id: i.id, box: i.box, boot: i.boot, direction: i.direction, units: i.units, start: i.start, end: i.end, source: i.source });
    }
    const v = s.eval?.witnesses?.valve;
    if (v && !map.has(`valve:${v.id}`)) {
      map.set(`valve:${v.id}`, { kind: 'valve', id: v.id, valveId: v.valveId, box: v.box, at: v.at, recordKind: v.kind });
    }
    const av = s.eval?.witnesses?.avail;
    if (av && !map.has(`avail:${av.id}`)) {
      map.set(`avail:${av.id}`, { kind: 'availability', id: av.id, box: av.box, units: av.units, allowed: av.allowed, local: av.local });
    }
  }
  return [...map.values()];
}

function buildAttempt({ batch, stage, source, marker, attemptNo, horizon, facts, grace }) {
  const id = `seg:${batch.batchId}:${stage.key}:${source}:a${attemptNo}`;
  const seg = {
    id,
    batchId: batch.batchId,
    box: batch.box,
    stageKey: stage.key,
    mode: stage.mode,
    source,
    attemptNo,
    makeup: !!marker.makeup,
    markerKind: marker.kind,
    markerServiceId: marker.serviceId,
    linkedServiceId: marker.linkedServiceId,
    startAt: marker.at,
    endAt: null,
    required: stage.required,
    minimum: stage.minimum,
    status: 'awaiting_evidence',
    qualified: [],
    gaps: [],
    failure: null,
    completedAt: null,
    qualifiedDuration: 0,
    longestRun: 0,
    witnesses: [],
    shortUnknown: false,
  };

  if (!Number.isFinite(marker.at) || marker.at === null) {
    seg.status = 'awaiting_evidence';
    return seg;
  }
  const end = Math.max(horizon, marker.at);
  const breakpoints = [
    ...facts.inlets.filter((i) => i.box === batch.box).flatMap((i) => [i.start, i.end]),
    ...facts.valves.map((v) => v.at),
    marker.at,
    end,
  ];
  const slices = sliceByBreakpoints(marker.at, end, breakpoints);

  let runLen = 0; // continuous：当前连续合格长度
  let runStart = null;
  let totalQualified = 0; // interruptible：可累积合格长度
  let qualifiedSliceCount = 0;
  let lastCode = null;
  const qSlices = [];

  for (const [s, e] of slices) {
    const evalResult = classifySlice({ box: batch.box, stage, source, slice: [s, e], facts });
    const len = e - s;
    lastCode = evalResult.code;
    if (evalResult.code === CODE_QUALIFIED) {
      qSlices.push({ start: s, end: e, eval: evalResult });
      seg.qualified.push({
        start: s,
        end: e,
        units: evalResult.level,
        inletIds: (evalResult.witnesses.inlets ?? []).map((i) => i.id),
        valveId: evalResult.witnesses.valve?.id ?? null,
      });
      const beforeRun = runLen;
      runLen += len;
      runStart = runStart ?? s;
      totalQualified += len;
      qualifiedSliceCount += 1;

      const required = stage.required;
      if (required !== null && required !== undefined) {
        if (stage.mode === MODE_CONTINUOUS && runLen >= required && seg.status !== 'completed') {
          seg.status = 'completed';
          seg.completedAt = s + Math.max(0, required - beforeRun);
        } else if (stage.mode === MODE_INTERRUPTIBLE && totalQualified >= required && seg.status !== 'completed') {
          seg.status = 'completed';
          seg.completedAt = s + Math.max(0, required - (totalQualified - len));
        }
      }
      seg.longestRun = Math.max(seg.longestRun, runLen);
      if (seg.status === 'completed') break;
    } else if (HARD_CODES.has(evalResult.code)) {
      seg.status = evalResult.code === CODE_BELOW_MIN ? 'failed_below_min' : 'failed_backflow';
      seg.endAt = s;
      seg.failure = {
        reason: evalResult.code,
        at: s,
        units: evalResult.level ?? null,
        inletIds: (evalResult.witnesses.inlets ?? []).map((i) => i.id),
        valveId: evalResult.witnesses.valve?.id ?? null,
      };
      seg.gaps.push({ start: s, end: e, kind: evalResult.code, duration: len, short: false });
      runLen = 0;
      runStart = null;
      break;
    } else {
      seg.gaps.push({
        start: s,
        end: e,
        kind: evalResult.code,
        duration: len,
        short: evalResult.code === CODE_UNKNOWN && len <= grace,
      });
      if (evalResult.code === CODE_UNKNOWN && len <= grace) seg.shortUnknown = true;
      runLen = 0;
      runStart = null;
    }
  }

  seg.qualified = mergeQualified(seg.qualified);
  seg.qualifiedDuration = seg.qualified.reduce((acc, q) => acc + (q.end - q.start), 0);
  seg.witnesses = qualifiedWitnessRefs(qSlices);

  if (seg.status !== 'completed' && seg.status !== 'failed_below_min' && seg.status !== 'failed_backflow') {
    if (!seg.qualified.length) seg.status = 'awaiting_evidence';
    // 只有扫描前沿停在未闭合缺口上时才“暂时待核”；段首/历史缺口不改变当前进行态。
    else if (GAP_CODES.has(lastCode)) seg.status = 'pending_verification';
    else seg.status = 'in_progress';
  }
  return seg;
}

function mergeQualified(entries) {
  const merged = mergeIntervals(entries.map((q) => [q.start, q.end]));
  return merged.map(([start, end]) => {
    const inside = entries.filter((q) => overlaps([start, end], [q.start, q.end]));
    return {
      start,
      end,
      units: Math.max(...inside.map((q) => q.units ?? 0)),
      inletIds: [...new Set(inside.flatMap((q) => q.inletIds))],
      valveId: inside.some((q) => q.valveId) ? inside.find((q) => q.valveId)?.valveId ?? inside[0]?.valveId ?? null : null,
    };
  });
}

function buildLineSegments(facts, batch, stage, source, horizon, grace) {
  const markers = collectMarkers(facts, batch, stage.key, source);
  return markers.map((marker, i) =>
    buildAttempt({ batch, stage, source, marker, attemptNo: i + 1, horizon, facts, grace }),
  );
}

// ---------------------------------------------------------------------------
// 供应 / 窗口 / 仲裁
// ---------------------------------------------------------------------------

export function wasteLevelAt(facts, t) {
  const basis = [];
  let level = null;
  for (const s of facts.supplies) {
    const covers = s.end > s.start ? overlaps([t, t + 1e-9], [s.start, s.end]) || (t >= s.start && t < s.end) : s.at === t;
    if (covers) {
      level = level === null ? s.units : Math.max(level, s.units);
      basis.push(s.id);
    }
  }
  // 点采样：取 t 之前最近一次。
  const points = facts.supplies.filter((s) => s.end === s.start && s.at !== null && s.at <= t).sort((a, b) => a.at - b.at || a.seq - b.seq);
  const latestPoint = points[points.length - 1];
  if (latestPoint) {
    level = latestPoint.units;
    basis.length = 0;
    basis.push(latestPoint.id);
  }
  const retained = facts.schedules
    .filter((s) => s.kind === 'retained' && s.at !== null && s.at <= t)
    .reduce((acc, s) => acc + s.units, 0);
  const plan = facts.schedules.filter((s) => s.kind === 'plan').length;
  return { level, retained, net: level === null ? null : level - retained, basis: [...new Set(basis)], planRecords: plan };
}

function trialIntervals(facts) {
  const starts = new Map();
  const intervals = [];
  for (const t of facts.trials) {
    if (t.action === 'start') starts.set(t.trialId, t.at);
    if (t.action === 'stop') {
      const s = starts.get(t.trialId) ?? t.at;
      intervals.push({ trialId: t.trialId, furnace: t.furnace ?? 'K', start: s, end: t.at });
    }
  }
  for (const [trialId, start] of starts) {
    intervals.push({ trialId, furnace: 'K', start, end: null }); // 未停：开口
  }
  return intervals;
}

export function selectWindow(windows, at) {
  if (!windows.length) return null;
  if (at === null || at === undefined) return windows[0] ?? null;
  const containing = windows.find((w) => w.start <= at && (w.end === null || at < w.end));
  if (containing) return containing;
  const upcoming = windows.find((w) => w.start >= at);
  return upcoming ?? windows[windows.length - 1] ?? null;
}

export function computeWindows(facts, opts = {}) {
  const at = opts.at ?? null;
  const minimum = opts.minimum ?? 0;
  const trials = trialIntervals(facts);
  // 窗口断点只来自实际供应采样、保留/计划排班与试验区间；入口采样端点不改变可供量。
  const allTimes = [
    ...facts.supplies.flatMap((s) => [s.start, s.end]),
    ...facts.schedules.map((s) => s.at),
    ...facts.trials.flatMap((t) => [t.at]),
  ].filter((t) => Number.isFinite(t));
  const horizon = opts.horizon ?? (allTimes.length ? Math.max(...allTimes) : 0);
  const from = at ?? (allTimes.length ? Math.min(...allTimes) : 0);
  const cuts = [...new Set([from, horizon, ...allTimes.filter((t) => t > from && t < horizon)])].sort((a, b) => a - b);
  // 有限片之后追加一个开口尾片 [lastCut, null)：点采样/保留是持续状态，
  // 未停试验下当前净量应延续到下一次变化或试验停止。
  const pieces = [];
  for (let i = 0; i < cuts.length - 1; i += 1) pieces.push([cuts[i], cuts[i + 1]]);
  pieces.push([cuts[cuts.length - 1], null]);

  const windows = [];
  let cur = null;
  for (const [a, b] of pieces) {
    const w = wasteLevelAt(facts, a); // 状态在左端点生效
    const trialActive = trials.some((tr) => tr.start <= a && (tr.end === null || a < tr.end));
    const usable = w.net !== null && w.net >= minimum && (trials.length === 0 || trialActive);
    if (usable) {
      // 仅合并净量相同的相邻片；供应/保留变化处必须切开，不能取历史最大净量。
      if (cur && (cur.end === a || (cur.end === null && a === cur.start)) && cur.netUnits === w.net) {
        cur.end = b; // b 可能为 null（开口）
        cur.basis = [...new Set([...cur.basis, ...w.basis])];
      } else {
        cur = { start: a, end: b, netUnits: w.net, basis: [...w.basis], retained: w.retained };
        windows.push(cur);
      }
    } else {
      cur = null;
    }
  }
  const planned = facts.schedules
    .filter((s) => s.kind === 'plan')
    .map((s) => ({ at: s.at, furnace: s.furnace, units: s.units, id: s.id, note: '中心计划，不计入实际可供量' }));
  return { windows, planned, selected: selectWindow(windows, at), basis: { note: '可供量只来自窑炉实际供应采样扣减供方保留；计划与换源回执不提高可供量' } };
}

export function arbitrate(facts, segments, opts = {}) {
  const at = opts.at ?? null;
  const allSegments = segments.flat();
  const protectedHolders = [];
  const assignments = [];
  for (const seg of allSegments) {
    if (seg.mode !== MODE_CONTINUOUS) continue;
    const terminal = seg.status === 'completed' || seg.status === 'failed_below_min' || seg.status === 'failed_backflow';
    if (seg.status === 'completed') continue;
    protectedHolders.push({
      box: seg.box,
      batchId: seg.batchId,
      stageKey: seg.stageKey,
      segmentId: seg.id,
      attemptNo: seg.attemptNo,
      status: seg.status,
      reason: '已开始的连续保温必须优先保障，共管不足时不得被可中断预热挤占',
    });
  }
  for (const seg of allSegments) {
    if (seg.status === 'completed') continue;
    if (seg.source === 'independent') {
      const avail = facts.availabilities.find((a) => a.box === seg.box && a.local && a.allowed.includes(seg.stageKey));
      assignments.push({
        box: seg.box,
        batchId: seg.batchId,
        stageKey: seg.stageKey,
        segmentId: seg.id,
        policy: avail ? 'interruptible-independent' : 'interruptible-shared-when-surplus',
        note: avail ? '使用本箱独立热源（local，无共管依赖），过程可中断、按合格时长累积' : '无独立热源凭据，仅可在保障保温后使用共管余量，且可被中断',
      });
    } else if (seg.mode === MODE_CONTINUOUS) {
      assignments.push({ box: seg.box, batchId: seg.batchId, stageKey: seg.stageKey, segmentId: seg.id, policy: 'protected-waste', note: '共管余热优先保障该连续保温段；接续动作不等于交付，仍需阀位+入口实证' });
    } else {
      assignments.push({ box: seg.box, batchId: seg.batchId, stageKey: seg.stageKey, segmentId: seg.id, policy: 'interruptible-waste', note: '可中断预热，让位于连续保温' });
    }
  }
  const w = wasteLevelAt(facts, at ?? (facts.supplies.at(-1)?.at ?? 0));
  const known = w.level === null
    ? { known: false, reason: '尚无窑炉实际供应采样；不得用共管升温或命令回执估算共管量' }
    : { known: true, supplyUnits: w.level, retainedUnits: w.retained, netUnits: w.net, basis: w.basis };
  return { protectedHolders, assignments, knownWaste: known };
}

// ---------------------------------------------------------------------------
// 报告组装
// ---------------------------------------------------------------------------

function detectLateSamples(facts) {
  const late = [];
  for (const [stream, list] of [['heat-common', facts.zones], ['heat-directional', facts.inlets]]) {
    let maxStart = -Infinity;
    let maxSeq = -Infinity;
    for (const r of [...list].sort((a, b) => a.seq - b.seq)) {
      const start = r.start;
      if (r.seq > maxSeq && start < maxStart) {
        late.push({ stream, id: r.id, seq: r.seq, businessStart: start, arrivedAfterSeq: maxSeq, note: '晚来采样：按其自身业务区间与箱号归位，不按到达顺序解释' });
      }
      maxStart = Math.max(maxStart, start);
      maxSeq = Math.max(maxSeq, r.seq);
    }
  }
  return late;
}

export function evaluate(events, opts = {}) {
  const untilSeq = opts.untilSeq ?? Number.MAX_SAFE_INTEGER;
  const visible = events.filter((e) => e.seq <= untilSeq);
  const cutoff = opts.at ?? null;
  const facts = buildFacts(visible, cutoff);

  const allTimes = [
    ...facts.zones.flatMap((z) => [z.start, z.end]),
    ...facts.inlets.flatMap((i) => [i.start, i.end]),
    ...facts.supplies.flatMap((s) => [s.start, s.end]),
    ...facts.valves.map((v) => v.at),
    ...facts.materials.map((m) => m.at),
    ...facts.schedules.map((s) => s.at),
    ...facts.actions.map((a) => a.at),
    ...facts.deliveries.map((d) => d.at),
  ].filter((t) => Number.isFinite(t));
  const horizon = opts.horizon ?? (allTimes.length ? Math.max(...allTimes) : 0);
  const grace = opts.grace ?? DEFAULT_GRACE;

  const batches = resolveBatches(facts);
  const segmentLines = [];
  const segmentsByBatch = {};
  const boxReports = {};

  // 箱集合来自批次画像，也来自入口/阀位来件本身——即使尚未办理申请，
  // 设备流里的箱级物证（正向/回流/阀位）也必须能被对账解释。
  const allBoxes = new Set([
    ...batches.map((b) => b.box).filter(Boolean),
    ...facts.inlets.map((i) => i.box).filter(Boolean),
    ...facts.valves.map((v) => v.box).filter(Boolean),
  ]);
  for (const box of allBoxes) {
    boxReports[box] = { box, pipeGroups: new Set(), inletRecords: [], valveRecords: [], confirmations: [], backflow: [], warnings: [] };
  }

  for (const batch of batches) {
    segmentsByBatch[batch.batchId] = [];
    const box = batch.box;
    if (!box) continue;
    boxReports[box] ??= { box, pipeGroups: new Set(), inletRecords: [], valveRecords: [], confirmations: [], backflow: [], warnings: [] };
    for (const zone of facts.zones.filter((z) => z.group)) boxReports[box].pipeGroups.add(zone.group);

    for (const stage of batch.profile) {
      for (const source of ['waste', 'independent']) {
        const segs = buildLineSegments(facts, batch, stage, source, horizon, grace);
        for (const seg of segs) {
          segmentLines.push(seg);
          segmentsByBatch[batch.batchId].push(seg);
        }
      }
    }
  }

  // 每箱的实证交付区间（阀位+入口同向；独立源需独立标记）。
  for (const box of Object.keys(boxReports)) {
    const report = boxReports[box];
    report.inletRecords = facts.inlets.filter((i) => i.box === box);
    report.valveRecords = facts.valves.filter((v) => v.box === box);
    const rangeEnd = horizon;
    const breaks = [...new Set([0, rangeEnd, ...report.inletRecords.flatMap((i) => [i.start, i.end]), ...facts.valves.map((v) => v.at)])].filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
    for (let i = 0; i < breaks.length - 1; i += 1) {
      const [s, e] = [breaks[i], breaks[i + 1]];
      if (e <= s) continue;
      const fakeStage = { key: '_proof', minimum: -Infinity, mode: MODE_CONTINUOUS };
      const c = classifySlice({ box, stage: fakeStage, source: 'waste', slice: [s, e], facts });
      if (c.code === CODE_QUALIFIED) {
        report.confirmations.push({ start: s, end: e, level: c.level, valveId: c.witnesses.valve?.id ?? null, inletIds: (c.witnesses.inlets ?? []).map((x) => x.id) });
      } else if (c.code === CODE_BACKFLOW) {
        report.backflow.push({ start: s, end: e, inletIds: c.witnesses.inlets.map((x) => x.id), units: c.witnesses.inlets[0]?.units ?? null });
      }
    }
    report.confirmations = mergeIntervals(report.confirmations.map((c) => [c.start, c.end])).map(([start, end]) => ({
      start, end,
      inletIds: [...new Set(report.confirmations.filter((c) => overlaps([start, end], [c.start, c.end])).flatMap((c) => c.inletIds))],
    }));
    report.backflow = mergeIntervals(report.backflow.map((c) => [c.start, c.end])).map(([start, end]) => ({ start, end }));
    report.pipeGroups = [...report.pipeGroups];
  }

  const pipe = facts.zones.reduce((acc, z) => {
    acc[z.group] ??= { group: z.group, intervals: [], records: [] };
    acc[z.group].intervals.push([z.start, z.end]);
    acc[z.group].records.push({ id: z.id, boot: z.boot, span: [z.start, z.end], units: z.units, seq: z.seq });
    acc[z.group].merged = mergeIntervals(acc[z.group].intervals);
    return acc;
  }, {});

  const warnings = buildWarnings({ facts, batches, segments: segmentLines, boxReports, late: detectLateSamples(facts) });
  const windows = computeWindows(facts, { minimum: opts.windowMinimum ?? 0, horizon });
  const arbitration = arbitrate(facts, Object.values(segmentsByBatch), { at: opts.at ?? horizon });

  const devices = buildDevices(facts);

  return {
    horizon,
    cutoff: cutoff ?? null,
    untilSeq: opts.untilSeq ?? null,
    facts,
    batches,
    segments: segmentLines,
    segmentsByBatch,
    boxReports,
    pipe,
    warnings,
    windows,
    arbitration,
    devices,
    lateSamples: detectLateSamples(facts),
  };
}

function buildDevices(facts) {
  const map = new Map();
  const touch = (key, d) => {
    const cur = map.get(key) ?? { id: key, boot: null, kind: 'unknown', lastSeq: 0, lastAt: null, events: [], online: true };
    Object.assign(cur, d);
    cur.lastSeq = Math.max(cur.lastSeq, d.lastSeq ?? 0);
    if (d.lastAt !== undefined && (cur.lastAt === null || d.lastAt >= cur.lastAt)) cur.lastAt = d.lastAt;
    map.set(key, cur);
  };
  for (const z of facts.zones) touch(`zone:${z.boot ?? z.id}`, { boot: z.boot, kind: 'old-common-zone', lastSeq: z.seq, lastAt: z.end });
  for (const i of facts.inlets) touch(`inlet:${i.boot ?? i.id}`, { boot: i.boot, kind: 'new-directional-inlet', box: i.box, lastSeq: i.seq, lastAt: i.end });
  for (const v of facts.valves) touch(`valve:${v.valveId ?? v.id}`, { kind: 'valve', valveId: v.valveId, lastSeq: v.seq, lastAt: v.at });
  for (const d of facts.devices) {
    const key = `device:${d.device}`;
    const cur = map.get(key) ?? { id: key, boot: d.boot, kind: 'device', lastSeq: 0, lastAt: null, events: [], online: true };
    cur.events.push({ status: d.status, at: d.at, reason: d.reason, seq: d.seq });
    cur.online = d.status === 'online' || d.status === 'reconnect';
    cur.lastSeq = Math.max(cur.lastSeq, d.seq);
    cur.lastAt = d.at;
    map.set(key, cur);
  }
  return [...map.values()].map((d) => ({ ...d, events: d.events.sort((a, b) => a.seq - b.seq) }));
}

function buildWarnings({ facts, segments, boxReports, late }) {
  const warnings = [];
  if (facts.zones.length) {
    warnings.push({
      code: 'COMMON_PIPE_ONLY',
      severity: 'info',
      message: '老仪表的共管温区来件只证明共享管路升温，不能给任何租户确认“已入箱得热”。',
      refs: facts.zones.map((z) => z.id),
    });
  }
  const accepted = facts.valves.filter((v) => v.kind === 'accepted');
  if (accepted.length) {
    warnings.push({
      code: 'COMMAND_RECEIPT_NOT_POSITION',
      severity: 'warn',
      message: `有 ${accepted.length} 条阀“accepted”来件仅为换源命令受理/回执，未计作阀位现场确认；实际换向以 applied 阀位与入口流向分别确认。`,
      refs: accepted.map((v) => v.id),
    });
  }
  for (const box of Object.keys(boxReports)) {
    const r = boxReports[box];
    const forwardNoValve = r.inletRecords.some((i) => i.direction === 'in');
    const appliedForBox = facts.valves.some((v) => v.kind === 'applied' && v.box === box);
    if (forwardNoValve && !appliedForBox) {
      warnings.push({
        code: 'FORWARD_INLET_WITHOUT_VALVE',
        severity: 'warn',
        box,
        message: `箱 ${box} 新仪表报告入箱正向流向，但没有指向该箱的 applied 阀位确认，换向交付不能成立。`,
        refs: r.inletRecords.filter((i) => i.direction === 'in').map((i) => i.id),
      });
    }
    if (r.backflow.length) {
      warnings.push({
        code: 'HEAT_BACKFLOW',
        severity: 'error',
        box,
        message: `箱 ${box} 入口出现反向（out）采样：热量回流，按当时实际接管与箱号解释，该时段不计入箱得热。`,
        refs: r.backflow.map((b) => b.inletIds).flat(),
      });
    }
    const valveButOut = r.valveRecords.some((v) => v.kind === 'applied') && r.backflow.length;
    if (valveButOut) {
      warnings.push({
        code: 'VALVE_AND_BACKFLOW_CONTRADICTION',
        severity: 'error',
        box,
        message: `箱 ${box} 虽有 applied 阀位，但入口实测回流：阀位与入口分别确认后仍判定未正向交付。`,
      });
    }
  }
  for (const s of segments) {
    if (s.status === 'pending_verification') {
      warnings.push({
        code: s.shortUnknown ? 'SHORT_EVIDENCE_UNKNOWN_PENDING' : 'EVIDENCE_GAP_PENDING',
        severity: 'warn',
        box: s.box,
        batchId: s.batchId,
        segmentId: s.id,
        message: s.shortUnknown
          ? `批次 ${s.batchId} 的 ${s.stageKey} 连续段出现短时证据未知（≤宽限）：暂列待核，保留已合格时长，不按失败处理，可补证接续。`
          : `批次 ${s.batchId} 的 ${s.stageKey} 存在待核证据缺口：缺口补证前段不闭合。`,
        refs: s.gaps.map((g) => g.kind),
      });
    }
    if (s.status === 'failed_below_min') {
      warnings.push({
        code: 'CONFIRMED_BELOW_MIN',
        severity: 'error',
        box: s.box,
        batchId: s.batchId,
        segmentId: s.id,
        message: `批次 ${s.batchId} 的 ${s.stageKey} 连续段在 t=${s.failure?.at} 经实测证实低于下限 ${s.minimum}：连续段到此结束，恢复后须重新计连续时间（补做/接续）。`,
        refs: s.failure?.inletIds ?? [],
      });
    }
    if (s.status === 'failed_backflow') {
      warnings.push({
        code: 'SEGMENT_BACKFLOW_TERMINATED',
        severity: 'error',
        box: s.box,
        batchId: s.batchId,
        segmentId: s.id,
        message: `批次 ${s.batchId} 的 ${s.stageKey} 段因入口回流在 t=${s.failure?.at} 终止。`,
      });
    }
    if (s.status === 'completed') {
      warnings.push({
        code: 'SEGMENT_CERTIFIED',
        severity: 'info',
        box: s.box,
        batchId: s.batchId,
        segmentId: s.id,
        message: `批次 ${s.batchId} 的 ${s.stageKey}（第 ${s.attemptNo} 次${s.makeup ? '补做' : ''}，${s.source}）已于 t=${s.completedAt} 完成并计可。`,
      });
    }
  }
  for (const l of late) {
    warnings.push({ code: 'LATE_SAMPLE_REATTRIBUTED', severity: 'info', ...l, message: `${l.note}（${l.id}，业务起点 t=${l.businessStart}，到达 seq=${l.seq}）` });
  }
  const offline = facts.devices.filter((d) => d.status === 'offline');
  if (offline.length) {
    warnings.push({
      code: 'DEVICE_DISCONNECTED',
      severity: 'warn',
      message: `设备断连 ${offline.length} 次：断连时段不产生证据，重连后按来件自身业务时间与箱号重建。`,
      refs: offline.map((d) => d.id),
    });
  }
  return warnings;
}

// 面向“后半阶段申请”的前序段可计性 + 实际温度来源 + 下次窗口。
export function stageView(evaluation, batchId, stageKey, at = null) {
  const batch = evaluation.batches.find((b) => b.batchId === batchId);
  const segs = evaluation.segmentsByBatch[batchId] ?? [];
  const prior = segs
    .filter((s) => s.stageKey !== stageKey)
    .sort((a, b) => a.startAt - b.startAt || a.attemptNo - b.attemptNo)
    .map((s) => ({
      segmentId: s.id,
      stageKey: s.stageKey,
      attemptNo: s.attemptNo,
      mode: s.mode,
      source: s.source,
      status: s.status,
      countable: s.status === 'completed',
      completedAt: s.completedAt,
      qualifiedDuration: s.qualifiedDuration,
      required: s.required,
      minimum: s.minimum,
      temperatureAttribution: s.witnesses
        .filter((w) => w.kind === 'inlet')
        .map((w) => ({ meterId: w.id, meterKind: 'new-directional-inlet', box: w.box, boot: w.boot, valueUnits: w.units, direction: w.direction, span: [w.start, w.end] })),
      valveConfirmation: s.witnesses.filter((w) => w.kind === 'valve'),
      note: s.status === 'completed'
        ? '该独立段已证实完成，后续任何段失败都不使其消失'
        : s.status === 'failed_below_min'
          ? '该段经证实低于下限，不可计为完整保温；已有凭据保留'
          : '该段尚未闭合（待核/进行中），暂不可计',
    }));
  const targetStage = batch?.profile.find((s) => s.key === stageKey);
  const windows = computeWindows(evaluation.facts, { minimum: targetStage?.minimum ?? 0 });
  const nextWindow = selectWindow(windows.windows, at);
  return {
    batchId,
    box: batch?.box ?? null,
    stageKey,
    requestedAt: at,
    previousSegments: prior,
    previousCountable: prior.filter((p) => p.countable),
    nextWindow,
    allWindows: windows.windows,
    plannedOnly: windows.planned,
    windowBasis: windows.basis,
  };
}
