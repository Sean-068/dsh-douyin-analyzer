import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderReport } from '../lib/render-report.js';

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-douyin-report-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('writes the standard Markdown report with evidence and timed edits', async t => {
  const workspaceRoot = await workspace(t);
  const result = await renderReport({
    reportData: {
      summary: '首帧需要更清晰的对比图。',
      trafficLight: 'YELLOW',
      timeline: [
        { startSec: 0, endSec: 2, issue: '焦点分散', action: '用特写 | 正面展示' },
        { issue: '未核对字幕', action: '补做有声回看' },
      ],
      evidenceNotes: ['已看 0 秒关键帧。'],
      promotionGate: { requested: false, recommended: false, reason: '用户未请求投流。' },
    },
  }, { workspaceRoot });
  assert.equal(result.saved, true);
  const report = await readFile(result.savePath, 'utf8');
  assert.ok(report.includes('0–2 s'));
  assert.ok(report.includes('用特写 \\| 正面展示'));
  assert.ok(report.includes('待定位'));
  assert.ok(report.includes('已看 0 秒关键帧。'));
  assert.ok(!report.includes('投流评估'));
});

test('rejects incomplete reports before changing the existing Markdown file', async t => {
  const workspaceRoot = await workspace(t);
  const target = join(workspaceRoot, 'douyin_audit_report.md');
  await renderReport({ reportData: { summary: '初稿' } }, { workspaceRoot });
  const previous = await readFile(target, 'utf8');
  await assert.rejects(renderReport({
    reportData: { summary: '修改稿', hookRewrite: '尚缺 [[TODO]]' },
  }, { workspaceRoot }), /占位符/);
  assert.equal(await readFile(target, 'utf8'), previous);
});

test('a red report omits paid-test parameters and renders the gate decision', async t => {
  const workspaceRoot = await workspace(t);
  const result = await renderReport({
    reportData: {
      summary: '开场黑屏。',
      trafficLight: 'RED',
      promotionGate: { requested: true, recommended: false, reason: '修复开场黑屏。' },
      promotion: { channel: 'DOU+' },
    },
  }, { workspaceRoot });
  const report = await readFile(result.savePath, 'utf8');
  assert.ok(report.includes('暂缓投流、先改片'));
  assert.ok(!report.includes('DOU+'));
});

test('paid-test parameters appear only after an explicit request and a passing gate', async t => {
  const workspaceRoot = await workspace(t);
  const reportData = {
    summary: '首帧演示前后差异。',
    trafficLight: 'GREEN',
    promotionGate: { recommended: true, reason: '完成成片检查。' },
    promotion: {
      channel: 'DOU+',
      entry: '分享 → DOU+上热门',
      objective: '互动',
      targeting: '同赛道受众',
      budget: '测试 40 元，预留 60 元',
      stopLoss: '达到试投预算即复盘',
      scaleUp: '达成预设互动目标后复测',
    },
  };
  const { savePath } = await renderReport({ reportData }, { workspaceRoot });
  assert.ok(!(await readFile(savePath, 'utf8')).includes('投流评估'));
  reportData.promotionGate.requested = true;
  await renderReport({ reportData }, { workspaceRoot });
  const report = await readFile(savePath, 'utf8');
  assert.ok(report.includes('DOU+'));
  assert.ok(report.includes('测试 40 元，预留 60 元'));
});
