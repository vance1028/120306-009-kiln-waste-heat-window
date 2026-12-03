import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { HeatService } from '../src/service.mjs';
import { MemoryStore } from '../src/store.mjs';
import { valveRouteAt, stageView } from '../src/engine.mjs';
import { overlaps, mergeIntervals } from '../src/time.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const inputs = JSON.parse(await readFile(join(root, 'inputs.json'), 'utf8'));

function fixture() {
  const svc = new HeatService(new MemoryStore());
  svc.ingestJson(inputs, 'inputs.json');
  svc.reconcile();
  return svc;
}

test('半开区间：端点相接不重叠，合并时可连成连续区间', () => {
  assert.equal(overlaps([4, 9], [9, 13]), false);
  assert.deepEqual(mergeIntervals([[4, 9], [1, 4]]), [[1, 9]]);
  assert.deepEqual(mergeIntervals([[10, 12], [2, 10]]), [[2, 12]]);
});

test('inputs.json：共管温区只证明共管升温，不能同时给两个租户确认得热', () => {
  const ev = fixture().evaluate();
  assert.deepEqual(ev.pipe.P.merged, [[1, 9]]);
  assert.deepEqual(Object.values(ev.boxReports).flatMap((r) => r.confirmations), []);
  assert.ok(ev.warnings.some((w) => w.code === 'COMMON_PIPE_ONLY'));
});

test('inputs.json：accepted 只是换源回执，applied 才是现场阀位', () => {
  const ev = fixture().evaluate();
  assert.equal(valveRouteAt(ev.facts.valves, 8), null);
  const route12 = valveRouteAt(ev.facts.valves, 12);
  assert.equal(route12.box, 'Y');
  assert.equal(route12.kind, 'applied');
  assert.ok(ev.warnings.some((w) => w.code === 'COMMAND_RECEIPT_NOT_POSITION'));
});

test('inputs.json：X 有入口正向但缺阀位 → 交付不成立，连续段待证', () => {
  const svc = fixture();
  const ev = svc.evaluate();
  assert.ok(ev.warnings.some((w) => w.code === 'FORWARD_INLET_WITHOUT_VALVE' && w.box === 'X'));
  const m = ev.segments.find((s) => s.id === 'seg:M:holding:waste:a1');
  assert.equal(m.mode, 'continuous');
  assert.equal(m.status, 'awaiting_evidence');
  assert.ok(m.gaps.some((g) => g.kind === 'no_valve'));
  // a1 之前的交付来件 a1(loading/received) 不改变段判定。
  assert.ok(ev.facts.deliveries.some((d) => d.id === 'deliv:a1' && d.kind === 'received'));
});

test('inputs.json：Y 阀位与入口分别确认后仍遇回流 → 按箱号解释为未交付', () => {
  const ev = fixture().evaluate();
  assert.deepEqual(ev.boxReports.Y.backflow.map((b) => [b.start, b.end]), [[9, 13]]);
  assert.ok(ev.warnings.some((w) => w.code === 'VALVE_AND_BACKFLOW_CONTRADICTION' && w.box === 'Y'));
  const n = ev.segments.find((s) => s.id === 'seg:N:preheat:independent:a1');
  assert.equal(n.status, 'failed_backflow');
  assert.equal(n.failure.reason, 'backflow');
  assert.equal(n.failure.at, 10);
});

test('inputs.json：晚来采样按自身业务区间归位并被识别', () => {
  const ev = fixture().evaluate();
  assert.ok(ev.lateSamples.some((l) => l.id === 'heat:h4' && l.businessStart === 1));
  assert.ok(ev.warnings.some((w) => w.code === 'LATE_SAMPLE_REATTRIBUTED'));
});

test('重复导入同一资料包幂等，事件数不变', () => {
  const svc = new HeatService(new MemoryStore());
  const first = svc.ingestJson(inputs, 'inputs.json');
  const count = svc.store.read().length;
  assert.equal(count, 14);
  const second = svc.ingestJson(inputs, 'inputs.json');
  assert.equal(svc.store.read().length, count);
  assert.ok(second.streams.every((s) => s.duplicated === s.stored));
  assert.ok(first.streams.every((s) => s.stored === dataCount(s.stream)));
});

function dataCount(stream) {
  return inputs[stream].length;
}

test('双确认规则：仅共管温区+命令回执不能交付；补 applied 阀位后入口同向才完成', () => {
  const svc = new HeatService(new MemoryStore());
  svc.apply({ serviceId: 'app', box: 'X', batchId: 'M', mode: 'continuous', minimum: 5, required: 4, at: 0 });
  svc.recordZone({ id: 'z1', group: 'P', span: [0, 10], units: 9 });
  svc.recordValve({ id: 'v-ack', box: 'X', at: 1, kind: 'accepted' });
  svc.recordInlet({ id: 'i1', box: 'X', span: [1, 5], direction: 'in', units: 6 });
  svc.continueBox({ serviceId: 'go', batchId: 'M', box: 'X', at: 1 });

  let ev = svc.reconcile().evaluation;
  let seg = ev.segments.find((s) => s.id === 'seg:M:holding:waste:a1');
  assert.equal(seg.status, 'awaiting_evidence');
  assert.equal(ev.boxReports.X.confirmations.length, 0);

  svc.recordValve({ id: 'v-app', box: 'X', at: 1, kind: 'applied' });
  ev = svc.reconcile().evaluation;
  seg = ev.segments.find((s) => s.id === 'seg:M:holding:waste:a1');
  assert.equal(seg.status, 'completed');
  assert.equal(seg.completedAt, 5);
  const inletWitness = seg.witnesses.find((w) => w.kind === 'inlet');
  assert.equal(inletWitness.id, 'i1');
  assert.ok(seg.witnesses.some((w) => w.kind === 'valve' && w.id === 'v-app'));
  assert.ok(!seg.witnesses.some((w) => w.id === 'z1'));
  assert.equal(svc.services().find((s) => s.id === 'go').status, 'delivered');
});

test('短时间证据未知=待核保留时长；证实低于下限=连续段终止并要求重新计', () => {
  const svc = new HeatService(new MemoryStore());
  svc.apply({ serviceId: 'app', box: 'X', batchId: 'U', mode: 'continuous', minimum: 5, required: 10, at: 0 });
  svc.continueBox({ serviceId: 'go', batchId: 'U', box: 'X', at: 0 });
  svc.recordValve({ id: 'v', box: 'X', at: 0, kind: 'applied' });
  svc.recordInlet({ id: 'q1', box: 'X', span: [0, 6], direction: 'in', units: 6 });
  const offSeq = svc.recordDeviceStatus({ id: 'off', device: 'm-x', status: 'offline', at: 6 }).seq;

  // 知识视图：断连后、补证前，只看到 seq<=offSeq 的事件，并以 t=8 为当前扫描边界。
  const known = svc.evaluate({ untilSeq: offSeq, horizon: 8 });
  const knownSeg = known.segments.find((s) => s.id === 'seg:U:holding:waste:a1');
  assert.equal(knownSeg.status, 'pending_verification');
  assert.equal(knownSeg.qualifiedDuration, 6);
  assert.equal(knownSeg.failure, null);
  assert.ok(knownSeg.gaps.some((g) => g.start === 6 && g.end === 8 && g.kind === 'unknown' && g.short === true));

  // 晚来缓存采样补证缺口并延续合格 → 段完成。
  svc.recordDeviceStatus({ id: 'on', device: 'm-x', status: 'reconnect', at: 8 });
  svc.recordInlet({ id: 'q-gap', box: 'X', span: [6, 8], direction: 'in', units: 6 });
  svc.recordInlet({ id: 'q2', box: 'X', span: [8, 12], direction: 'in', units: 6 });
  const done = svc.reconcile().evaluation.segments.find((s) => s.id === 'seg:U:holding:waste:a1');
  assert.equal(done.status, 'completed');
  assert.equal(done.completedAt, 10);
});

test('证实低于工序下限：连续段在测点终止，恢复后新尝试重新计时', () => {
  const svc = new HeatService(new MemoryStore());
  svc.apply({ serviceId: 'app', box: 'Y', batchId: 'L', mode: 'continuous', minimum: 5, required: 6, at: 0 });
  svc.continueBox({ serviceId: 'go1', batchId: 'L', box: 'Y', at: 0 });
  svc.recordValve({ id: 'v', box: 'Y', at: 0, kind: 'applied' });
  svc.recordInlet({ id: 'q-ok', box: 'Y', span: [0, 4], direction: 'in', units: 7 });
  svc.recordInlet({ id: 'q-low', box: 'Y', span: [4, 6], direction: 'in', units: 2 });
  let ev = svc.reconcile().evaluation;
  const a1 = ev.segments.find((s) => s.id === 'seg:L:holding:waste:a1');
  assert.equal(a1.status, 'failed_below_min');
  assert.equal(a1.failure.at, 4);
  assert.equal(a1.failure.units, 2);
  assert.deepEqual(a1.failure.inletIds, ['q-low']);
  assert.equal(svc.services().find((s) => s.id === 'go1').status, 'accepted');

  // 恢复后值班员办补做，新连续尝试完成；失败尝试及其办理服务作为历史保留。
  svc.recordInlet({ id: 'q-back', box: 'Y', span: [6, 12], direction: 'in', units: 7 });
  svc.createMakeup({ serviceId: 'mk', batchId: 'L', box: 'Y', stageKey: 'holding', at: 6, reason: '证实下限失败后重新计连续时间' });
  ev = svc.reconcile().evaluation;
  const a2 = ev.segments.find((s) => s.id === 'seg:L:holding:waste:a2');
  assert.equal(a2.status, 'completed');
  assert.equal(a2.makeup, true);
  assert.equal(a2.completedAt, 12);
  assert.equal(svc.services().find((s) => s.id === 'mk').status, 'delivered');
  const go1After = svc.services().find((s) => s.id === 'go1');
  assert.equal(go1After.status, 'accepted');
  assert.equal(go1After.derivedSegment.status, 'failed_below_min');
});

test('可中断预热按合格时长跨缺口累积；独立热源必须有 local 可用凭据且入口标记来源', () => {
  const svc = new HeatService(new MemoryStore());
  svc.apply({
    serviceId: 'app', box: 'Y', batchId: 'N', mode: 'interruptible', minimum: 4, required: 8, at: 0,
    profile: [{ key: 'preheat', mode: 'interruptible', minimum: 4, required: 8 }],
  });
  svc.startIndependentPreheat({ serviceId: 'py', batchId: 'N', box: 'Y', at: 0 });
  svc.recordInlet({ id: 'y1', box: 'Y', span: [0, 4], direction: 'in', units: 4, source: 'independent' });
  let seg = svc.reconcile().evaluation.segments.find((s) => s.id === 'seg:N:preheat:independent:a1');
  assert.equal(seg.status, 'awaiting_evidence', '缺少 availability local 凭据时独立热源不成立');

  svc.recordAvailability({ id: 'ay', box: 'Y', allowed: ['preheat'], units: 4, local: true });
  svc.recordInlet({ id: 'y2', box: 'Y', span: [5, 9], direction: 'in', units: 4, source: 'independent' });
  seg = svc.reconcile().evaluation.segments.find((s) => s.id === 'seg:N:preheat:independent:a1');
  assert.equal(seg.status, 'completed');
  assert.equal(seg.qualifiedDuration, 8);
  assert.equal(seg.completedAt, 9);
  assert.deepEqual(seg.witnesses.filter((w) => w.kind === 'inlet').map((w) => w.id).sort(), ['y1', 'y2']);
});

test('可供量=实际供应−供方保留；中心计划与命令回执不提高可供量', () => {
  const svc = new HeatService(new MemoryStore());
  svc.startTrial({ serviceId: 't', trialId: 'K1', at: 0 });
  svc.recordKilnSupply({ id: 'ks', at: 2, units: 20 });
  svc.recordSchedule({ id: 'ret', at: 10, kind: 'retained', units: 6 });
  svc.recordSchedule({ id: 'plan', at: 10, kind: 'plan', units: 99 });
  svc.recordValve({ id: 'ack', box: 'X', at: 10, kind: 'accepted' });

  const w = svc.windows({ minimum: 5, at: 12 });
  const current = w.selected;
  assert.equal(current.netUnits, 14, '20 实际供应 − 6 保留 = 14');
  assert.ok(!current.basis.includes('plan'));
  assert.ok(w.planned.some((p) => p.id === 'plan' && p.units === 99));
  const ov = svc.overview();
  assert.equal(ov.arbitration.knownWaste.netUnits, 14);
});

test('已证实完成的独立段不会因另一段失败而消失', () => {
  const svc = new HeatService(new MemoryStore());
  svc.apply({
    serviceId: 'app', box: 'X', batchId: 'M', at: 0,
    profile: [
      { key: 'holding', mode: 'continuous', minimum: 5, required: 4 },
      { key: 'second_half', mode: 'continuous', minimum: 5, required: 4 },
    ],
  });
  svc.continueBox({ serviceId: 'h1', batchId: 'M', stageKey: 'holding', at: 0 });
  svc.recordValve({ id: 'v', box: 'X', at: 0, kind: 'applied' });
  svc.recordInlet({ id: 'i-h', box: 'X', span: [0, 4], units: 6 });
  svc.reconcile(); // holding 完成

  svc.continueBox({ serviceId: 'h2', batchId: 'M', stageKey: 'second_half', at: 4 });
  svc.recordInlet({ id: 'i-bad', box: 'X', span: [4, 6], units: 1 });
  svc.reconcile(); // second_half 失败

  const segs = svc.segments('M');
  const holding = segs.find((s) => s.stageKey === 'holding');
  const second = segs.find((s) => s.stageKey === 'second_half');
  assert.equal(holding.status, 'completed');
  assert.equal(second.status, 'failed_below_min');
  const view = stageView(svc.evaluate(), 'M', 'second_half', 6);
  assert.equal(view.previousCountable.length, 1);
  assert.equal(view.previousCountable[0].segmentId, holding.id);
});
