import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeatService } from '../src/service.mjs';

test('JSONL 事件库：服务/设备重连重启后仍能查明哪一次服务完成，重复来件幂等', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-persist-'));
  try {
    const s1 = HeatService.open(dir);
    s1.apply({ serviceId: 'p-apply', box: 'X', batchId: 'P1', mode: 'continuous', minimum: 5, required: 3, at: 0 });
    assert.ok(existsSync(join(dir, 'events.jsonl')), '首次写入后应生成 events.jsonl');
    s1.startTrial({ serviceId: 'p-trial', trialId: 'PT', at: 0 });
    s1.recordKilnSupply({ id: 'p-ks', at: 1, units: 10 });
    s1.continueBox({ serviceId: 'p-go', batchId: 'P1', box: 'X', at: 0 });
    s1.recordValve({ id: 'p-v', box: 'X', at: 0, kind: 'applied' });
    s1.recordInlet({ id: 'p-i', box: 'X', span: [0, 3], units: 6 });
    const rec = s1.reconcile();
    assert.ok(rec.delivered.some((d) => d.serviceId === 'p-go'));
    assert.equal(s1.services().find((s) => s.id === 'p-go').status, 'delivered');

    const eventsBeforeReplay = s1.store.read().length;
    // 设备重连后重发同一批采样/阀位：按稳定 id 去重。
    s1.recordInlet({ id: 'p-i', box: 'X', span: [0, 3], units: 6 });
    s1.recordValve({ id: 'p-v', box: 'X', at: 0, kind: 'applied' });
    s1.reconcile();
    assert.equal(s1.store.read().length, eventsBeforeReplay);

    // 模拟服务进程重启：用同一数据目录新建服务，重放事件日志。
    const s2 = HeatService.open(dir);
    const go = s2.services().find((s) => s.id === 'p-go');
    assert.equal(go.status, 'delivered');
    assert.equal(go.deliveries[0].segmentId, 'seg:P1:holding:waste:a1');
    assert.equal(go.deliveries[0].proof.witnesses.some((w) => w.id === 'p-i'), true);
    const seg = s2.segments('P1')[0];
    assert.equal(seg.status, 'completed');
    assert.equal(seg.completedAt, 3);

    // 重启后仍可继续办理（补做/新段），历史交付不丢。
    s2.createMakeup({ serviceId: 'p-mk', batchId: 'P1', stageKey: 'holding', at: 3, reason: '重启后补做登记' });
    s2.reconcile();
    assert.ok(s2.services().some((s) => s.id === 'p-mk'));
    assert.equal(s2.services().find((s) => s.id === 'p-go').status, 'delivered');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
