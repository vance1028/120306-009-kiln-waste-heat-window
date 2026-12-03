// 终端中文格式化：把引擎结构化结果打印成值班员可读的对账报告。
import { sumLength } from './time.mjs';

const STATUS_TEXT = {
  completed: '已完成计可',
  failed_below_min: '证实低于下限·连续段终止',
  failed_backflow: '热量回流·段终止',
  pending_verification: '待核（证据缺口可补证）',
  in_progress: '进行中',
  awaiting_evidence: '已登记·尚无合格证据',
};

const CODE_TEXT = {
  qualified: '合格',
  below_min: '低于工序下限（实测证实）',
  backflow: '入口回流',
  unknown: '证据未知',
  no_valve: '缺阀位现场确认',
  route_other: '阀位指向其他箱',
  no_source: '缺独立热源凭据',
  conflict: '采样相互矛盾',
};

function line(s = '') { return s; }

export function formatReportText(ev) {
  const out = [];
  out.push(line('================ 余热接入与工位接续 · 对账报告 ================'));
  out.push(`业务时刻上界 t=${ev.horizon}（合成节拍，计时窗左闭右开）；业务截止 at=${ev.cutoff ?? '—'}；知识 seq 上限=${ev.untilSeq ?? '全部'}`);

  out.push('', '【一】共管温区（老仪表 common，只证明共管升温）');
  const groups = Object.values(ev.pipe);
  if (!groups.length) out.push('  （无共管温区来件）');
  for (const g of groups) {
    const spans = g.merged.map(([a, b]) => `[${a},${b})`).join(' ∪ ');
    out.push(`  共管组 ${g.group}: 合并温区 ${spans}；来件 ${g.records.map((r) => `${r.id}@[${r.span[0]},${r.span[1]})u${r.units}`).join('，')}`);
  }

  out.push('', '【二】各箱实际接管与双确认（阀位 applied + 入口流向分别确认）');
  const boxes = Object.keys(ev.boxReports).sort();
  if (!boxes.length) out.push('  （尚无箱级来件）');
  for (const box of boxes) {
    const r = ev.boxReports[box];
    out.push(`  ── 箱 ${box} ──`);
    const valveNow = ev.facts.valves.filter((v) => v.kind === 'applied').at(-1);
    const routeForBox = ev.facts.valves.filter((v) => v.kind === 'applied' && v.box === box).at(-1);
    out.push(`    阀位: applied 现场确认 ${routeForBox ? `最近指向 ${box} @t=${routeForBox.at}（${routeForBox.id}）` : '无指向本箱的 applied 记录'}；accepted 回执 ${ev.facts.valves.filter((v) => v.kind === 'accepted').length} 条（不计阀位）`);
    for (const i of r.inletRecords) {
      out.push(`    新仪表入口 ${i.id} boot=${i.boot ?? '-'} @箱${i.box} [${i.start},${i.end}) direction=${i.direction} units=${i.units}${i.source ? ` source=${i.source}` : ''}`);
    }
    if (r.confirmations.length) {
      for (const c of r.confirmations) out.push(`    ✔ 双确认正向交付 [${c.start},${c.end})（阀 ${c.valveId}，入口 ${c.inletIds.join('+')}）`);
    } else {
      out.push('    ✘ 没有任何“阀位+入口”同时成立的本箱正向交付区间');
    }
    for (const b of r.backflow) out.push(`    ⚠ 回流区间 [${b.start},${b.end})：不计入箱得热，按当时箱号解释`);
  }

  out.push('', '【三】批次段账本（已完成独立段永不因他段失败而消失）');
  for (const batch of ev.batches) {
    const segs = ev.segmentsByBatch[batch.batchId] ?? [];
    out.push(`  批次 ${batch.batchId}（箱 ${batch.box ?? '?'}，模式 ${batch.mode}，下限 ${batch.minimum}）`);
    if (!segs.length) out.push('    （尚无接续/预热/补做服务登记）');
    for (const s of segs) {
      const req = s.required === null ? '未给时长' : `${s.required}`;
      out.push(`    · ${s.stageKey}/${s.source} 第${s.attemptNo}次${s.makeup ? '(补做)' : ''} [${s.startAt}${s.endAt !== null ? `→${s.endAt}` : ''}] => ${STATUS_TEXT[s.status] ?? s.status}；要求 ${req}，已证合格 ${s.qualifiedDuration}`);
      if (s.completedAt !== null) out.push(`      完成时刻 t=${s.completedAt}；实际温度凭据: ${s.witnesses.filter((w) => w.kind === 'inlet').map((w) => `${w.id}(boot=${w.boot ?? '-'},u${w.units})`).join('、') || '无'}`);
      if (s.failure) out.push(`      终止原因 ${s.failure.reason} @t=${s.failure.at}${s.failure.units !== null ? `，实测 units=${s.failure.units}` : ''}；证据 ${(s.failure.inletIds ?? []).join('+') || '-'}`);
      for (const g of s.gaps) out.push(`      缺口 [${g.start},${g.end}) ${CODE_TEXT[g.kind] ?? g.kind}（长 ${g.duration}${g.short ? '，短于宽限→待核不判失败' : ''}）`);
    }
  }

  out.push('', '【四】分配仲裁与已知可供量');
  const a = ev.arbitration;
  out.push(`  已知共管余热: ${a.knownWaste.known ? `供应 ${a.knownWaste.supplyUnits} − 供方保留 ${a.knownWaste.retainedUnits} = 净 ${a.knownWaste.netUnits}（凭据 ${a.knownWaste.basis.join('+')}）` : a.knownWaste.reason}`);
  for (const h of a.protectedHolders) out.push(`  ★ 优先保障: 箱${h.box} 批次${h.batchId} ${h.stageKey} 连续保温（${h.segmentId}，状态 ${h.status}）`);
  for (const as of a.assignments) out.push(`  - 箱${as.box} ${as.stageKey}: ${as.policy} —— ${as.note}`);
  out.push('  下次可用窗口（仅实际供应−保留）:');
  if (!ev.windows.windows.length) out.push('    （当前无满足下限的实际窗口；计划项不计入）');
  for (const w of ev.windows.windows) out.push(`    [${w.start},${w.end === null ? '∞（开口）' : w.end}) 净 units≈${w.netUnits} 凭据 ${w.basis.join('+')}`);
  for (const p of ev.windows.planned) out.push(`    · 计划来件 ${p.id} @t=${p.at} units=${p.units}：${p.note}`);

  out.push('', '【五】告警与解释');
  if (!ev.warnings.length) out.push('  （无）');
  for (const w of ev.warnings) out.push(`  [${w.severity === 'error' ? '错误' : w.severity === 'warn' ? '注意' : '信息'}] ${w.message}`);
  out.push('==============================================================');
  return out.join('\n');
}

export function formatServicesText(services) {
  const out = ['================ 服务办理台账（重连/重启后可查） ================'];
  if (!services.length) out.push('（尚无服务办理记录）');
  for (const s of services) {
    const state = s.status === 'delivered' ? '✔ 交付完成' : `◌ 已受理${s.derivedSegment ? ` / 段状态=${s.derivedSegment.status}` : ''}`;
    out.push(`- ${s.id} [${s.kind}] t=${s.at ?? '-'} 批次=${s.batchId ?? '-'} 箱=${s.box ?? '-'} 阶段=${s.stageKey ?? '-'} => ${state}`);
    for (const d of s.deliveries ?? []) {
      out.push(`    └ 完成段 ${d.segmentId} @t=${d.completedAt}，合格时长 ${d.qualifiedDuration}；对账 seq=${d.seq}`);
    }
  }
  return out.join('\n');
}

export function formatSecondHalfText(view, serviceId) {
  const out = [];
  out.push(`==== 后半阶段申请 ${serviceId ?? ''}：批次 ${view.batchId}（箱 ${view.box}）====`);
  out.push('前序段可计性:');
  for (const p of view.previousSegments) {
    out.push(`  - ${p.segmentId} ${p.stageKey}/${p.source} 第${p.attemptNo}次 => ${STATUS_TEXT[p.status] ?? p.status}；可计=${p.countable ? '是' : '否'}${p.completedAt !== null ? `，完成于 t=${p.completedAt}` : ''}`);
    out.push(`    说明: ${p.note}`);
    if (p.temperatureAttribution.length) {
      out.push('    实际温度由谁给出:');
      for (const t of p.temperatureAttribution) {
        out.push(`      · 新入箱仪表 ${t.meterId}（boot=${t.boot ?? '-'}，箱${t.box}）[${t.span[0]},${t.span[1]}) 实测 units=${t.valueUnits}（${t.direction === 'in' ? '入箱正向' : '反向'}）`);
      }
    } else {
      out.push('    实际温度凭据: 无（共管老温区不能替代入箱实测）');
    }
  }
  out.push('可供的下次窗口:');
  if (view.nextWindow) out.push(`  => [${view.nextWindow.start},${view.nextWindow.end === null ? '∞' : view.nextWindow.end}) 净 units≈${view.nextWindow.netUnits}（${view.nextWindow.basis.join('+')}）`);
  else out.push('  => 暂无由实际供应扣减保留后满足工序下限的窗口');
  for (const p of view.plannedOnly) out.push(`  · 中心计划 ${p.id} @t=${p.at} units=${p.units} 仅作计划展示，不计入可供量`);
  return out.join('\n');
}

export function formatOverviewText(ov) {
  return [
    '==== 服务总览 ====',
    `事件 ${ov.counts.events}；批次 ${ov.counts.batches}；段 ${ov.counts.segments}（完成 ${ov.counts.completed}/失败 ${ov.counts.failed}/待核 ${ov.counts.pending}）；服务 ${ov.counts.services}；告警 ${ov.counts.warnings}`,
    `已知共管量: ${ov.arbitration.knownWaste.known ? `净 ${ov.arbitration.knownWaste.netUnits}（供应 ${ov.arbitration.knownWaste.supplyUnits}−保留 ${ov.arbitration.knownWaste.retainedUnits}）` : ov.arbitration.knownWaste.reason}`,
    ...ov.warnings.filter((w) => w.severity === 'error' || w.severity === 'warn').map((w) => `[${w.severity}] ${w.message}`),
  ].join('\n');
}

export { sumLength };
