// 工位接续服务：把“办理”用例落到事件日志，并调用纯引擎做对账。
// 所有写操作都是事件；同一 serviceId / obsId 重复提交幂等，
// 设备重连或服务重启后重放事件即可查明哪一次服务完成。
import { MemoryStore, makeId, openStore } from './store.mjs';
import { evaluate, stageView, selectWindow } from './engine.mjs';

const RECORD_TYPES = {
  'kiln-supply': 'recordKilnSupply',
  schedule: 'recordSchedule',
  valve: 'recordValve',
  zone: 'recordZone',
  inlet: 'recordInlet',
  material: 'recordMaterial',
  availability: 'recordAvailability',
  device: 'recordDeviceStatus',
  delivery: 'recordDelivery',
};

export class HeatService {
  constructor(store = new MemoryStore(), options = {}) {
    this.store = store;
    this.grace = options.grace ?? 3;
  }

  static open(dataDir, options) {
    return new HeatService(openStore(dataDir), options);
  }

  // -- 基础追加 -------------------------------------------------------------

  _obs(type, payload, obsId) {
    const id = obsId ?? makeId('obs');
    const result = this.store.append({
      id: `evt:${type}:${id}`,
      type,
      payload: { obsId: id, ...payload },
    });
    return { obsId: id, duplicated: result.duplicated, seq: result.event.seq };
  }

  _action(type, payload, serviceId) {
    const sid = serviceId ?? makeId('svc');
    const result = this.store.append({
      id: `action:${sid}`,
      type,
      payload: { serviceId: sid, ...payload },
    });
    return { serviceId: sid, duplicated: result.duplicated, seq: result.event.seq };
  }

  // -- 新热利用申请 ----------------------------------------------------------

  apply(input = {}) {
    const box = input.box;
    if (!box) throw new Error('申请必须指定公用箱号 box（X/Y）');
    const batchId = input.batchId ?? `B-${box}`;
    const mode = input.mode ?? 'continuous';
    const minimum = Number(input.minimum ?? 0);
    let profile = Array.isArray(input.profile) ? input.profile : null;
    if (!profile) {
      const key = input.stageKey ?? (mode === 'continuous' ? 'holding' : 'preheat');
      profile = [{
        key,
        mode,
        minimum,
        required: input.required === undefined || input.required === null ? null : Number(input.required),
      }];
    }
    profile = profile.map((s) => ({
      key: String(s.key),
      mode: s.mode ?? (s.key === 'preheat' ? 'interruptible' : 'continuous'),
      minimum: Number(s.minimum ?? minimum),
      required: s.required === undefined || s.required === null ? null : Number(s.required),
    }));
    if (!profile.length) throw new Error('工艺画像 profile 不能为空');
    const result = this._action('svc.application', {
      tenant: input.tenant ?? null,
      box,
      batchId,
      mode,
      minimum,
      profile,
      at: input.at ?? 0,
      note: input.note ?? null,
    }, input.serviceId);
    return { ok: true, kind: 'application', ...result, batchId, profile };
  }

  // -- 试验起停（窑炉中试） --------------------------------------------------

  startTrial(input = {}) {
    if (!input.trialId) throw new Error('试验起停必须给出 trialId');
    const result = this._action('svc.trial', {
      action: 'start',
      trialId: input.trialId,
      furnace: input.furnace ?? 'K',
      at: Number(input.at ?? 0),
      note: input.note ?? '中试窑试烧开始，余热可外送',
    }, input.serviceId);
    return { ok: true, kind: 'trial-start', ...result };
  }

  stopTrial(input = {}) {
    if (!input.trialId) throw new Error('试验起停必须给出 trialId');
    const result = this._action('svc.trial', {
      action: 'stop',
      trialId: input.trialId,
      furnace: input.furnace ?? 'K',
      at: Number(input.at ?? 0),
      note: input.note ?? '中试结束，余热外送窗口关闭',
    }, input.serviceId);
    return { ok: true, kind: 'trial-stop', ...result };
  }

  // -- 各类现场来件（终端分别录入 / 设备流导入） ------------------------------

  recordKilnSupply(input = {}) {
    if (input.units === undefined) throw new Error('窑炉供应采样必须给出 units（实际余热水平）');
    return this._obs('obs.kiln-supply', {
      trialId: input.trialId ?? null,
      furnace: input.furnace ?? 'K',
      at: input.at === undefined ? null : Number(input.at),
      span: input.span ?? null,
      duration: input.duration ?? null,
      units: Number(input.units),
      boot: input.boot ?? null,
      note: input.note ?? null,
    }, input.id);
  }

  recordSchedule(input = {}) {
    if (input.at === undefined) throw new Error('排班/保留记录必须给出 at');
    const kind = input.kind === 'plan' ? 'plan' : 'retained';
    return this._obs('obs.schedule', {
      at: Number(input.at),
      kind,
      furnace: input.furnace ?? 'K',
      units: Number(input.units ?? 0),
      note: input.note ?? (kind === 'retained' ? '供方留给下一次中试的保留热量' : '中心计划（不得据此提高可供量）'),
    }, input.id);
  }

  recordValve(input = {}) {
    if (!input.box || input.at === undefined) throw new Error('阀位来件必须给出 box 与 at');
    const kind = input.kind === 'accepted' ? 'accepted' : 'applied';
    return this._obs('obs.valve', {
      valveId: input.valveId ?? 'V-MAIN',
      box: input.box,
      at: Number(input.at),
      kind,
      boot: input.boot ?? null,
      note: kind === 'applied' ? '现场确认阀位（实际换向证据之一）' : '换源命令受理/回执（不等于阀位）',
    }, input.id);
  }

  recordZone(input = {}) {
    if (!input.span) throw new Error('老仪表温区来件必须给出 span=[start,end]');
    return this._obs('obs.zone', {
      group: input.group ?? 'P',
      boot: input.boot ?? null,
      span: input.span,
      units: Number(input.units ?? 0),
    }, input.id);
  }

  recordInlet(input = {}) {
    if (!input.box || !input.span) throw new Error('新仪表入箱来件必须给出 box 与 span');
    const direction = input.direction === 'out' ? 'out' : 'in';
    return this._obs('obs.inlet', {
      box: input.box,
      boot: input.boot ?? null,
      span: input.span,
      direction,
      units: Number(input.units ?? 0),
      source: input.source === 'independent' ? 'independent' : input.source === 'waste' ? 'waste' : null,
    }, input.id);
  }

  recordMaterial(input = {}) {
    if (!input.batch || input.at === undefined) throw new Error('物料进出必须给出 batch 与 at');
    return this._obs('obs.material', {
      batch: input.batch,
      kind: input.kind === 'unloaded' ? 'unloaded' : 'loaded',
      at: Number(input.at),
    }, input.id);
  }

  recordAvailability(input = {}) {
    if (!input.box) throw new Error('独立热源可用资料必须给出 box');
    const allowed = Array.isArray(input.allowed) ? input.allowed : [input.allowed ?? 'preheat'];
    return this._obs('obs.availability', {
      box: input.box,
      allowed,
      units: Number(input.units ?? 0),
      local: input.local === false ? false : true,
    }, input.id);
  }

  recordDeviceStatus(input = {}) {
    if (!input.device) throw new Error('设备状态必须给出 device 标识');
    const status = ['online', 'offline', 'reconnect'].includes(input.status) ? input.status : 'online';
    return this._obs('obs.device', {
      device: input.device,
      boot: input.boot ?? null,
      status,
      at: input.at === undefined ? null : Number(input.at),
      reason: input.reason ?? null,
    }, input.id);
  }

  recordDelivery(input = {}) {
    if (!input.batch || !input.stage) throw new Error('交付来件必须给出 batch 与 stage');
    return this._obs('obs.delivery', {
      batch: input.batch,
      stage: input.stage,
      kind: input.kind ?? 'recorded',
      at: input.at === undefined ? null : Number(input.at),
    }, input.id);
  }

  // -- 办理：接续 / 独立预热 / 后半阶段申请 / 补做 ----------------------------

  // 值班员在余热可再次送出时为“已开始的连续保温”办一箱接续。
  // 动作本身只登记服务，不宣布交付；交付仍由阀位+入口证据对账产生。
  continueBox(input = {}) {
    if (!input.batchId) throw new Error('接续必须给出 batchId');
    const result = this._action('svc.continue', {
      batchId: input.batchId,
      box: input.box ?? null,
      stageKey: input.stageKey ?? 'holding',
      source: input.source ?? 'waste',
      at: Number(input.at ?? 0),
      linkedServiceId: input.linkedServiceId ?? null,
      note: input.note ?? '值班员办理余热接续（优先保障连续保温）',
    }, input.serviceId);
    return { ok: true, kind: 'continue', ...result };
  }

  // 另一箱在自己的独立热源上做可中断预热（需 availability local 凭据）。
  startIndependentPreheat(input = {}) {
    if (!input.batchId) throw new Error('独立预热必须给出 batchId');
    const result = this._action('svc.preheat', {
      batchId: input.batchId,
      box: input.box ?? null,
      stageKey: 'preheat',
      source: 'independent',
      at: Number(input.at ?? 0),
      linkedServiceId: input.linkedServiceId ?? null,
      note: input.note ?? '另一箱在本箱独立热源上进行可中断预热',
    }, input.serviceId);
    return { ok: true, kind: 'independent-preheat', ...result };
  }

  // 使用者向试验端申请后半阶段，并查看前一段是否可计、实际温度来源、下次窗口。
  requestSecondHalf(input = {}) {
    if (!input.batchId) throw new Error('后半阶段申请必须给出 batchId');
    const action = this._action('svc.second-half', {
      batchId: input.batchId,
      box: input.box ?? null,
      stageKey: input.stageKey ?? 'second_half',
      at: Number(input.at ?? 0),
      note: input.note ?? '向试验端申请后半阶段',
    }, input.serviceId);
    // 视图基于当前全部已收事件（含晚来采样，按业务时间归位）；at 仅用于选取申请时刻的窗口。
    const evaluation = this.evaluate();
    const view = stageView(evaluation, input.batchId, input.stageKey ?? 'second_half', input.at ?? null);
    return { ok: true, kind: 'second-half-request', ...action, view };
  }

  // 供热变化 / 验证不足后的补做（可主动申请完整重做）；历史已完成独立段不删除。
  createMakeup(input = {}) {
    if (!input.batchId) throw new Error('补做必须给出 batchId');
    const result = this._action('svc.makeup', {
      batchId: input.batchId,
      box: input.box ?? null,
      stageKey: input.stageKey ?? 'holding',
      source: input.source ?? 'waste',
      at: Number(input.at ?? 0),
      reason: input.reason ?? '供热变化或真实验证不足，按工序要求补做',
      redoComplete: input.redoComplete !== false,
      linkedServiceId: input.linkedServiceId ?? null,
    }, input.serviceId);
    return { ok: true, kind: 'makeup', ...result };
  }

  // -- 设备来件流导入（inputs.json 形态 / 多个设备进程） ----------------------

  ingestRecords(source, stream, records) {
    if (!Array.isArray(records)) throw new Error('ingestRecords 需要数组来件');
    const mapped = [];
    let duplicated = 0;
    records.forEach((rec, index) => {
      const m = mapRawRecord(stream, rec, index);
      if (!m) return;
      const recordKey = rec.id ?? `idx${index}`;
      const eventId = `ingest:${source ?? 'local'}:${stream}:${recordKey}`;
      const r = this.store.append({ id: eventId, type: m.type, payload: { ...m.payload, ingestSource: source ?? null } });
      mapped.push({ id: rec.id ?? null, index, type: m.type, seq: r.event.seq, duplicated: r.duplicated });
      if (r.duplicated) duplicated += 1;
    });
    return { ok: true, source: source ?? null, stream, received: records.length, stored: mapped.length, duplicated, mapped };
  }

  ingestJson(data, source = 'inputs.json') {
    const streams = Object.keys(data).filter((k) => Array.isArray(data[k]));
    const results = [];
    for (const stream of streams) results.push(this.ingestRecords(source, stream, data[stream]));
    return { ok: true, source, streams: results };
  }

  // -- 对账：纯评估 + 把“服务交付完成”幂等落账 ------------------------------

  evaluate(opts = {}) {
    return evaluate(this.store.read(), { grace: this.grace, ...opts });
  }

  reconcile(opts = {}) {
    // 返回给调用方的视图允许按业务时刻/seq 回看；但交付落账始终以全部已收证据
    // 的全量评估为准，避免用动作时刻做截止而漏掉跨区间完成的段。
    const evaluation = this.evaluate(opts);
    const truth = this.evaluate();
    const delivered = [];
    for (const seg of truth.segments) {
      if (seg.status !== 'completed') continue;
      const serviceIds = [seg.markerServiceId, seg.linkedServiceId].filter((id) => id && (id.startsWith('svc_') || id.startsWith('action:') || /^svc-/.test(id) || this._isActionService(id)));
      for (const serviceId of [...new Set(serviceIds)]) {
        const eventId = `delivered:${serviceId}`;
        const r = this.store.append({
          id: eventId,
          type: 'svc.delivered',
          payload: {
            serviceId,
            segmentId: seg.id,
            batchId: seg.batchId,
            box: seg.box,
            stageKey: seg.stageKey,
            attemptNo: seg.attemptNo,
            makeup: seg.makeup,
            completedAt: seg.completedAt,
            qualifiedDuration: seg.qualifiedDuration,
            proof: { qualified: seg.qualified, witnesses: seg.witnesses },
            reconciledAt: new Date().toISOString(),
          },
        });
        delivered.push({ serviceId, segmentId: seg.id, duplicated: r.duplicated });
      }
    }
    return { ok: true, evaluation, delivered };
  }

  _isActionService(id) {
    return this.store.read().some((e) => e.type.startsWith('svc.') && e.type !== 'svc.delivered' && e.payload?.serviceId === id);
  }

  // -- 查询 -----------------------------------------------------------------

  services() {
    const events = this.store.read();
    const byId = new Map();
    for (const e of events) {
      if (!e.type.startsWith('svc.') || e.type === 'svc.delivered') continue;
      const id = e.payload?.serviceId ?? e.id;
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          kind: e.type.replace('svc.', ''),
          seq: e.seq,
          ts: e.ts,
          at: e.payload?.at ?? null,
          batchId: e.payload?.batchId ?? null,
          box: e.payload?.box ?? null,
          stageKey: e.payload?.stageKey ?? null,
          source: e.payload?.source ?? null,
          detail: e.payload?.note ?? null,
          status: 'accepted',
          deliveries: [],
        });
      }
    }
    for (const e of events) {
      if (e.type !== 'svc.delivered') continue;
      const id = e.payload.serviceId;
      const rec = byId.get(id) ?? { id, kind: 'delivery', seq: e.seq, status: 'accepted', deliveries: [] };
      rec.status = 'delivered';
      rec.deliveries.push({
        segmentId: e.payload.segmentId,
        batchId: e.payload.batchId,
        stageKey: e.payload.stageKey,
        completedAt: e.payload.completedAt,
        qualifiedDuration: e.payload.qualifiedDuration,
        proof: e.payload.proof ?? null,
        seq: e.seq,
      });
      byId.set(id, rec);
    }
    // 关联派生段状态，便于终端展示“进行中/失败/待核”。
    let evaluation = null;
    try {
      evaluation = this.evaluate();
    } catch {
      evaluation = null;
    }
    for (const rec of byId.values()) {
      if (rec.status === 'delivered') continue;
      if (!evaluation || !rec.batchId) continue;
      const segs = evaluation.segmentsByBatch[rec.batchId] ?? [];
      const linked = segs.filter((s) =>
        (rec.stageKey ? s.stageKey === rec.stageKey : true) &&
        (rec.source ? s.source === rec.source : true) &&
        (s.markerServiceId === rec.id || s.linkedServiceId === rec.id));
      const latest = linked.at(-1);
      if (latest) rec.derivedSegment = { segmentId: latest.id, status: latest.status, completedAt: latest.completedAt, failure: latest.failure };
    }
    return [...byId.values()].sort((a, b) => a.seq - b.seq);
  }

  segments(batchId) {
    const evaluation = this.evaluate();
    return batchId ? evaluation.segmentsByBatch[batchId] ?? [] : evaluation.segments;
  }

  devices() {
    return this.evaluate().devices;
  }

  windows(opts = {}) {
    const evaluation = this.evaluate();
    const selected = selectWindow(evaluation.windows.windows, opts.at ?? null);
    return { ...evaluation.windows, selected, at: opts.at ?? null };
  }

  overview(opts = {}) {
    const evaluation = this.evaluate(opts);
    return {
      ok: true,
      horizon: evaluation.horizon,
      counts: {
        events: this.store.read().length,
        batches: evaluation.batches.length,
        segments: evaluation.segments.length,
        completed: evaluation.segments.filter((s) => s.status === 'completed').length,
        failed: evaluation.segments.filter((s) => s.status.startsWith('failed')).length,
        pending: evaluation.segments.filter((s) => s.status === 'pending_verification').length,
        warnings: evaluation.warnings.length,
        services: this.services().length,
      },
      arbitration: evaluation.arbitration,
      windows: evaluation.windows,
      warnings: evaluation.warnings,
      devices: evaluation.devices,
    };
  }
}

// 原始来件流 -> 领域事件映射（与 inputs.json 的流词汇一致）。
export function mapRawRecord(stream, rec, index = 0) {
  if (!rec || typeof rec !== 'object') return null;
  const rid = rec.id ?? `${stream}-${index}`;
  switch (stream) {
    case 'heat':
      if (rec.kind === 'common') {
        return { type: 'obs.zone', payload: { obsId: `heat:${rid}`, group: rec.group ?? 'P', boot: rec.boot ?? null, span: rec.span, units: rec.units ?? 0 } };
      }
      if (rec.kind === 'directional') {
        return { type: 'obs.inlet', payload: { obsId: `heat:${rid}`, box: rec.box, boot: rec.boot ?? null, span: rec.span, direction: rec.direction === 'out' ? 'out' : 'in', units: rec.units ?? 0, source: null } };
      }
      return { type: 'obs.raw', payload: { stream, record: rec } };
    case 'valves':
      return {
        type: 'obs.valve',
        payload: {
          obsId: `valve:${rid}`,
          valveId: rec.valveId ?? 'V-MAIN',
          box: rec.box,
          at: rec.at,
          kind: rec.kind === 'applied' ? 'applied' : 'accepted',
          boot: rec.boot ?? null,
        },
      };
    case 'batches':
      return { type: 'obs.batch', payload: { obsId: `batch:${rid}`, batchId: rec.id ?? rid, id: rec.id, box: rec.box, mode: rec.mode, minimum: rec.minimum ?? 0, state: rec.state ?? 'registered' } };
    case 'schedules':
      return { type: 'obs.schedule', payload: { obsId: `sched:${rid}`, at: rec.at, kind: rec.kind === 'retained' ? 'retained' : 'plan', furnace: rec.furnace ?? 'K', units: rec.units ?? 0 } };
    case 'field':
      return { type: 'obs.material', payload: { obsId: `field:${rid}`, batch: rec.batch, kind: rec.kind === 'unloaded' ? 'unloaded' : 'loaded', at: rec.at } };
    case 'availability':
      return { type: 'obs.availability', payload: { obsId: `avail:${rid}`, box: rec.box, allowed: rec.allowed ?? ['preheat'], units: rec.units ?? 0, local: rec.local !== false } };
    case 'delivery':
      return { type: 'obs.delivery', payload: { obsId: `deliv:${rid}`, batch: rec.batch, stage: rec.stage, kind: rec.kind, at: rec.at } };
    default:
      return { type: 'obs.raw', payload: { stream, record: rec } };
  }
}

export { RECORD_TYPES };
