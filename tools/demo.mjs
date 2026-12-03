#!/usr/bin/env node
// 合成管路端到端演练（带断言）：
//  阶段一：导入 inputs.json 制约型现场资料，验证“共管升温不能双确认”、
//          阀位/入口分别确认、accepted 回执不算阀位、回流按箱解释、晚来采样归位、保留量。
//  阶段二：在独立事件库上跑完整值班叙事——申请、试验起停、保留、接续、
//          短时未知缺口待核与补证、证实低于下限终止、补做、独立热源预热累积、
//          后半阶段申请/可计性/温度归因/下次窗口、重启后仍可查明完成的服务。
// 运行：node tools/demo.mjs   （成功退出码 0，并打印末行 DEMO_RESULT <json>）
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { HeatService } from '../src/service.mjs';
import { valveRouteAt } from '../src/engine.mjs';
import { formatServicesText } from '../src/format.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const inputs = JSON.parse(await readFile(join(root, 'inputs.json'), 'utf8'));

const log = (...a) => console.log(...a);
const result = { ok: false, phase1: {}, phase2: {} };
const dirs = [];

try {
  // =========================================================================
  // 阶段一：inputs.json 现场资料的克制解释
  // =========================================================================
  log('\n================ 阶段一：导入 inputs.json 制约来件 ================');
  const dir1 = mkdtempSync(join(tmpdir(), 'kw-fixture-'));
  dirs.push(dir1);
  const s1 = HeatService.open(dir1);
  s1.ingestJson(inputs, 'inputs.json');
  const r1 = s1.reconcile();
  const e1 = r1.evaluation;

  // 晚来的 h4（[1,4)，在数组中排在最后）与 h1（[4,9)）按业务区间合并为 [1,9)。
  assert.deepEqual(e1.pipe.P.merged, [[1, 9]], '共管 P 温区应按业务时间合并晚来采样 h4+h1 为 [1,9)');
  assert.ok(e1.pipe.P.records.some((r) => r.id === 'heat:h4'), 'h4 必须作为共管记录保留');

  // 同一批共管来件不能给两个租户确认得热：两个箱都没有双确认交付区间。
  for (const box of ['X', 'Y']) {
    assert.equal(e1.boxReports[box].confirmations.length, 0, `箱 ${box} 不得仅凭现有来件确认正向交付`);
  }

  // X：新仪表 h2 报告入箱 [7,10) u6，但没有任何 applied 阀位指向 X。
  const xWarn = e1.warnings.find((w) => w.code === 'FORWARD_INLET_WITHOUT_VALVE' && w.box === 'X');
  assert.ok(xWarn, 'X 应触发“有入口正向但缺阀位确认”告警');
  const segM = e1.segments.find((s) => s.id === 'seg:M:holding:waste:a1');
  assert.ok(segM, 'M 的连续保温段应由 loaded/started 自动建立');
  assert.equal(segM.status, 'awaiting_evidence', 'M 在缺阀位确认时不得判为合格交付');
  assert.ok(segM.gaps.some((g) => g.kind === 'no_valve'), 'M 时间线应含 no_valve 缺口');

  // 阀位词汇：v1 accepted@8 只是回执；v2 applied@12 才是现场阀位。
  assert.equal(valveRouteAt(e1.facts.valves, 8), null, 't=8 时 accepted 不得充当阀位');
  assert.equal(valveRouteAt(e1.facts.valves, 12)?.box, 'Y', 't=12 起 applied 阀位指向 Y');

  // Y：阀位虽在 12 指向 Y，但入口 h3 全程 out（回流 [9,13)）。
  assert.deepEqual(e1.boxReports.Y.backflow.map((b) => [b.start, b.end]), [[9, 13]], 'Y 回流区间应解释为 [9,13)');
  const segN = e1.segments.find((s) => s.id === 'seg:N:preheat:independent:a1');
  assert.ok(segN, 'N 的可中断预热应由 requested 来件 + independent-Y 资料建立');
  assert.equal(segN.status, 'failed_backflow', 'N 预热窗口被实测回流终止');
  assert.equal(segN.failure.at, 10, 'N 在请求时刻 t=10 即遇到回流');
  assert.ok(e1.warnings.some((w) => w.code === 'VALVE_AND_BACKFLOW_CONTRADICTION' && w.box === 'Y'));

  // 保留与独立热源资料被正确归一。
  assert.ok(e1.facts.schedules.some((s) => s.kind === 'retained' && s.units === 4 && s.at === 10), 't=10 供方保留 4 单位必须入事实');
  assert.ok(e1.facts.availabilities.some((a) => a.id === 'avail:independent-Y' && a.local && a.allowed.includes('preheat')));
  assert.ok(e1.lateSamples.some((l) => l.id === 'heat:h4'), '应识别晚来原供应/温区采样 h4');
  assert.ok(e1.warnings.some((w) => w.code === 'COMMAND_RECEIPT_NOT_POSITION'));
  assert.ok(e1.warnings.some((w) => w.code === 'COMMON_PIPE_ONLY'));

  // 重复导入幂等：事件不重复。
  const before = s1.store.read().length;
  s1.ingestJson(inputs, 'inputs.json');
  assert.equal(s1.store.read().length, before, '重复导入同一来件不得产生重复事件');
  result.phase1 = {
    pipePMerged: e1.pipe.P.merged,
    confirmedBoxes: Object.entries(e1.boxReports).filter(([, r]) => r.confirmations.length).map(([b]) => b),
    M: segM.status,
    N: segN.status,
    lateSamples: e1.lateSamples.map((l) => l.id),
    events: before,
  };
  log('  ✔ 共管 P 合并为 [1,9)（含晚来 h4）；X=有入口无阀位→不确认；Y=applied@12 但入口回流→失败；',
    '\n    accepted 回执不计阀位；重复导入幂等。');

  // =========================================================================
  // 阶段二：完整值班叙事（独立事件库，落盘，验证重启查账）
  // =========================================================================
  log('\n================ 阶段二：接续 / 未知缺口 / 下限失败 / 补做 ================');
  const dir2 = mkdtempSync(join(tmpdir(), 'kw-live-'));
  dirs.push(dir2);
  const svc = HeatService.open(dir2);

  svc.apply({
    serviceId: 'svc-apply-x', tenant: '园区公用烘箱·X 工位', box: 'X', batchId: 'M', at: 0,
    profile: [
      { key: 'holding', mode: 'continuous', minimum: 5, required: 12 },
      { key: 'second_half', mode: 'continuous', minimum: 5, required: 6 },
    ],
  });
  svc.apply({
    serviceId: 'svc-apply-y', tenant: '园区公用烘箱·Y 工位', box: 'Y', batchId: 'N', at: 0,
    profile: [{ key: 'preheat', mode: 'interruptible', minimum: 4, required: 10 }],
  });
  svc.recordAvailability({ id: 'ind-Y', box: 'Y', allowed: ['preheat'], units: 4, local: true });
  svc.startTrial({ serviceId: 'svc-trial-k1', trialId: 'K1', furnace: 'K', at: 0 });
  svc.recordKilnSupply({ id: 'ks1', at: 2, units: 20, trialId: 'K1' });
  svc.recordSchedule({ id: 'ret-k', at: 10, kind: 'retained', furnace: 'K', units: 4 }); // 供方自留
  svc.recordSchedule({ id: 'plan-k', at: 20, kind: 'plan', furnace: 'K', units: 18 }); // 中心计划≠可供
  svc.recordMaterial({ id: 'wm1', batch: 'M', kind: 'loaded', at: 1 });
  svc.continueBox({ serviceId: 'svc-x-hold', batchId: 'M', box: 'X', stageKey: 'holding', source: 'waste', at: 1 });
  svc.recordValve({ id: 'vx1', valveId: 'V-MAIN', box: 'X', at: 2, kind: 'applied', boot: 'valve-a' });
  svc.recordZone({ id: 'zp1', group: 'P', boot: 'old-a', span: [2, 12], units: 9 }); // 老表：共管升温
  svc.recordInlet({ id: 'ix1', box: 'X', boot: 'new-x', span: [2, 10], direction: 'in', units: 6 });

  // C1 @t=10：连续保温已合格累积 8 拍，未到 12；仲裁把 X 列为优先保障。
  let rec = svc.reconcile({ at: 10 });
  let ev = rec.evaluation;
  let hold = ev.segments.find((s) => s.id === 'seg:M:holding:waste:a1');
  assert.equal(hold.status, 'in_progress');
  assert.equal(hold.qualifiedDuration, 8);
  assert.equal(hold.completedAt, null);
  assert.ok(ev.arbitration.protectedHolders.some((h) => h.box === 'X' && h.segmentId === hold.id));
  log('  ✔ t=10：X 保温连续合格 8/12，仲裁锁定 X 为受保护连续保温；共管老温区 u9 仅作背景。');

  // t=11：X 新入口设备断连，[10,11) 短时证据未知——待核，不判失败，时长保留。
  svc.recordDeviceStatus({ id: 'dx1', device: 'inlet-x', boot: 'new-x', status: 'offline', at: 11, reason: '采样网关断连' });
  rec = svc.reconcile({ at: 11 });
  ev = rec.evaluation;
  hold = ev.segments.find((s) => s.id === 'seg:M:holding:waste:a1');
  assert.equal(hold.status, 'pending_verification', '短时未知应进入待核而非失败');
  assert.equal(hold.failure, null);
  assert.equal(hold.qualifiedDuration, 8, '已合格时长必须保留');
  assert.ok(hold.gaps.some((g) => g.start === 10 && g.end === 11 && g.kind === 'unknown' && g.short === true));
  assert.equal(svc.services().find((s) => s.id === 'svc-x-hold').status, 'accepted', '未完成前服务不得标记交付');
  log('  ✔ t=11：入口设备断连造成 1 拍短时未知 → 段“待核”，8 拍合格时长保留，未产生失败结论。');

  // t=12 重连，晚来的缓存采样补证 [10,12) 合格；[12,17) 继续合格；供应采样降到 12。
  svc.recordDeviceStatus({ id: 'dx2', device: 'inlet-x', boot: 'new-x', status: 'reconnect', at: 12 });
  svc.recordInlet({ id: 'ixg', box: 'X', boot: 'new-x', span: [10, 12], direction: 'in', units: 6 });
  svc.recordInlet({ id: 'ix2', box: 'X', boot: 'new-x', span: [12, 17], direction: 'in', units: 7 });
  svc.recordKilnSupply({ id: 'ks2', at: 10, units: 12, trialId: 'K1' });
  rec = svc.reconcile({ at: 14 });
  ev = rec.evaluation;
  hold = ev.segments.find((s) => s.id === 'seg:M:holding:waste:a1');
  assert.equal(hold.status, 'completed', '补证后连续 [2,14) 满 12 拍应完成');
  assert.equal(hold.completedAt, 14);
  const attrIds = hold.witnesses.filter((w) => w.kind === 'inlet').map((w) => w.id).sort();
  assert.deepEqual(attrIds, ['ix1', 'ix2', 'ixg'], '实际温度归因必须来自新入箱仪表');
  assert.ok(hold.witnesses.some((w) => w.kind === 'valve' && w.id === 'vx1'));
  assert.ok(!hold.witnesses.some((w) => w.id === 'zp1'), '共管老温区不能充当箱内实际温度凭据');
  const svcHold = svc.services().find((s) => s.id === 'svc-x-hold');
  assert.equal(svcHold.status, 'delivered');
  assert.equal(svcHold.deliveries[0].segmentId, hold.id);
  log('  ✔ t=14：重连后晚来缓存采样按 [10,12) 归位补证，X 保温于 t=14 完成；温度由新入口仪表 ix1/ixg/ix2 给出。');

  // Y：另一箱在自己的独立热源上做可中断预热，两段合格累积 4+6=10。
  svc.startIndependentPreheat({ serviceId: 'svc-y-pre', batchId: 'N', box: 'Y', at: 3 });
  svc.recordInlet({ id: 'iy1', box: 'Y', boot: 'new-y', span: [3, 7], direction: 'in', units: 4, source: 'independent' });
  svc.recordInlet({ id: 'iy2', box: 'Y', boot: 'new-y', span: [9, 15], direction: 'in', units: 4, source: 'independent' });
  rec = svc.reconcile({ at: 15 });
  const yPre = rec.evaluation.segments.find((s) => s.id === 'seg:N:preheat:independent:a1');
  assert.equal(yPre.status, 'completed');
  assert.equal(yPre.qualifiedDuration, 10, 'interruptible 按资料跨缺口累积');
  assert.equal(yPre.completedAt, 15);
  assert.equal(svc.services().find((s) => s.id === 'svc-y-pre').status, 'delivered');
  log('  ✔ Y：独立热源预热 [3,7)+[9,15) 跨中断累积满 10，t=15 完成；不占用共管优先量。');

  // 使用者向试验端申请后半阶段：前序保温可计、归因清晰、下次窗口=实际供应扣保留。
  const sh = svc.requestSecondHalf({ serviceId: 'svc-x-sh', batchId: 'M', box: 'X', at: 14, stageKey: 'second_half' });
  assert.equal(sh.view.previousCountable.length, 1);
  assert.equal(sh.view.previousCountable[0].segmentId, 'seg:M:holding:waste:a1');
  assert.ok(sh.view.previousCountable[0].temperatureAttribution.some((t) => t.meterId === 'ixg'));
  assert.equal(sh.view.nextWindow.netUnits, 8, '窗口净量=实际供应12−保留4，而非计划18');
  assert.deepEqual(sh.view.nextWindow.basis, ['ks2']);
  log('  ✔ 后半阶段申请：前序保温可计；实际温度来源列明；下次窗口净 8（供应12−自留4），中心计划 u18 不计入。');

  // 值班员接续后半阶段；[17,19) 实测 units=2 证实低于下限 5 → 连续段终止。
  svc.continueBox({ serviceId: 'svc-x-sh-run', batchId: 'M', box: 'X', stageKey: 'second_half', source: 'waste', at: 15, linkedServiceId: 'svc-x-sh' });
  svc.recordInlet({ id: 'ix4', box: 'X', boot: 'new-x', span: [17, 19], direction: 'in', units: 2 });
  rec = svc.reconcile({ at: 18 });
  ev = rec.evaluation;
  const b1 = ev.segments.find((s) => s.id === 'seg:M:second_half:waste:a1');
  assert.equal(b1.status, 'failed_below_min');
  assert.equal(b1.failure.at, 17);
  assert.equal(b1.failure.units, 2);
  assert.deepEqual(b1.failure.inletIds, ['ix4']);
  // 已完成的保温独立段不受影响。
  const holdAgain = svc.segments('M').find((s) => s.id === 'seg:M:holding:waste:a1');
  assert.equal(holdAgain.status, 'completed');
  assert.equal(svc.services().find((s) => s.id === 'svc-x-hold').status, 'delivered');
  const shSvc = svc.services().find((s) => s.id === 'svc-x-sh');
  assert.equal(shSvc.status, 'accepted', '后半阶段请求在失败尝试后仍未交付');
  assert.equal(shSvc.derivedSegment.status, 'failed_below_min');
  log('  ✔ t=17：后半段实测 u2<下限5 → 证实低于工序下限，连续段终止并重置；此前 t=14 完成的保温段仍然计可。');

  // 余热再次送出（新实际供应采样 + 入口恢复），值班员办补做（新连续尝试）。
  svc.recordKilnSupply({ id: 'ks3', at: 19, units: 20, trialId: 'K1' });
  svc.recordInlet({ id: 'ix5', box: 'X', boot: 'new-x', span: [19, 25], direction: 'in', units: 7 });
  svc.createMakeup({
    serviceId: 'svc-x-mk', batchId: 'M', box: 'X', stageKey: 'second_half', source: 'waste', at: 19,
    reason: '经证实低于下限，按工序要求重新计连续时间并完整补做', linkedServiceId: 'svc-x-sh',
  });
  svc.stopTrial({ serviceId: 'svc-trial-k1-stop', trialId: 'K1', at: 26 });
  rec = svc.reconcile();
  ev = rec.evaluation;
  const b2 = ev.segments.find((s) => s.id === 'seg:M:second_half:waste:a2');
  assert.equal(b2.status, 'completed', '补做的新连续段 [19,25) 满 6 拍应完成');
  assert.equal(b2.completedAt, 25);
  assert.equal(b2.makeup, true);
  for (const id of ['svc-x-mk', 'svc-x-sh']) {
    const s = svc.services().find((x) => x.id === id);
    assert.equal(s.status, 'delivered', `${id} 应随补做段交付落账`);
    assert.equal(s.deliveries[0].segmentId, b2.id);
  }
  const runSvc = svc.services().find((s) => s.id === 'svc-x-sh-run');
  assert.equal(runSvc.status, 'accepted');
  assert.equal(runSvc.derivedSegment.status, 'failed_below_min', '失败的第一次尝试保留为历史，不被抹掉');

  // 全量窗口：计划项单独列出且绝不进入窗口凭据。
  assert.ok(ev.windows.planned.some((p) => p.id === 'plan-k'));
  assert.ok(!ev.windows.windows.some((w) => w.basis.includes('plan-k')));
  const recoveryWindow = ev.windows.windows.find((w) => w.start <= 19 && (w.end === null || w.end >= 25));
  assert.ok(recoveryWindow, '应存在覆盖补做区间 [19,25) 的实际窗口');
  assert.ok(recoveryWindow.netUnits >= 16);

  // 幂等：重复录入同一采样 / 重复对账不产生重复事件或交付账。
  const eventsNow = svc.store.read().length;
  svc.recordInlet({ id: 'ix5', box: 'X', boot: 'new-x', span: [19, 25], direction: 'in', units: 7 });
  svc.reconcile();
  assert.equal(svc.store.read().length, eventsNow, '相同 obsId 重放必须幂等');

  // 设备端/服务重连重启：用同一事件库新起服务，仍能查明每次完成的服务。
  const svc2 = HeatService.open(dir2);
  const services2 = svc2.services();
  const deliveredIds = services2.filter((s) => s.status === 'delivered').map((s) => s.id).sort();
  assert.deepEqual(deliveredIds, ['svc-x-hold', 'svc-x-mk', 'svc-x-sh', 'svc-y-pre'].sort());
  const shAfter = services2.find((s) => s.id === 'svc-x-sh');
  assert.equal(shAfter.deliveries[0].segmentId, 'seg:M:second_half:waste:a2');
  const mSegs = svc2.segments('M').map((s) => `${s.id}:${s.status}`);
  assert.ok(mSegs.includes('seg:M:holding:waste:a1:completed'));
  assert.ok(mSegs.includes('seg:M:second_half:waste:a1:failed_below_min'));
  assert.ok(mSegs.includes('seg:M:second_half:waste:a2:completed'));
  log('  ✔ t=25：补做段完成；后半申请与补做服务均落“交付完成”；失败尝试与已完成保温并存。');
  log('  ✔ 重启服务重放 events.jsonl 后：4 次服务交付可查（svc-x-hold / svc-y-pre / svc-x-sh / svc-x-mk）。');

  result.phase2 = {
    segments: svc.segments().map((s) => ({ id: s.id, status: s.status, completedAt: s.completedAt })),
    deliveredServices: deliveredIds,
    events: svc.store.read().length,
    restartDelivered: services2.filter((s) => s.status === 'delivered').length,
  };
  result.ok = true;

  log('\n-------------------- 服务台账（重启后同样可见） --------------------');
  log(formatServicesText(svc.services()));
  log('\n🎉 全部合成规则演练与断言通过。');
  console.log('DEMO_RESULT ' + JSON.stringify(result));
} catch (error) {
  result.error = error.message;
  console.error('\n❌ 演练失败：', error.stack ?? error.message);
  console.log('DEMO_RESULT ' + JSON.stringify(result));
  process.exitCode = 1;
} finally {
  if (result.ok) for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
