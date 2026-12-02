import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveReportPath } from './path-guard.js';

const template = new URL('../templates/audit-report.md', import.meta.url);
const scoreLabels = [
  ['hook3s', '前 3 秒钩子', 20],
  ['pacing5s', '前 5 秒与整体节奏', 20],
  ['visualAudioQuality', '声画质量', 20],
  ['tagAccuracy', '标题与标签精准度', 20],
  ['complianceSafety', '内容与合规初筛', 20],
  ['totalScore', '总分', 100],
];
const promotionLabels = [
  ['channel', '渠道'],
  ['entry', '入口'],
  ['objective', '目标'],
  ['targeting', '定向'],
  ['budget', '预算与分配'],
  ['stopLoss', '止损条件'],
  ['scaleUp', '追投条件'],
];
const lightLabels = { GREEN: '绿灯', YELLOW: '黄灯', RED: '红灯' };

function plainText(value, fallback = '待核实') {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  return value.trim().replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])
    .replace(/[\\`*_~[\]|#!]/g, '\\$&');
}

function cell(value) {
  return plainText(value).replace(/\s*\r?\n\s*/g, ' / ');
}

function list(items, fallback) {
  if (!items?.length) return fallback;
  return items.map(item => `- ${plainText(item).replace(/\r?\n/g, '\n  ')}`).join('\n');
}

function scoreTable(scores) {
  if (!scores) return '未提供规则评分。';
  const rows = scoreLabels.map(([key, label, max]) => {
    const value = scores[key];
    if (!Number.isFinite(value) || value < 0 || value > max) {
      throw new Error(`报告评分 ${key} 必须在 0–${max} 之间。`);
    }
    return `| ${label} | ${value} / ${max} |`;
  });
  return ['| 维度 | 得分 |', '| --- | ---: |', ...rows].join('\n');
}

function timelineTable(entries) {
  if (!entries?.length) return '暂无逐秒整改项。';
  const rows = entries.map(({ startSec, endSec, issue, action, priority }) => {
    if ((startSec !== undefined && (!Number.isFinite(startSec) || startSec < 0))
      || (endSec !== undefined && (!Number.isFinite(endSec) || startSec === undefined || endSec < startSec))) {
      throw new Error('逐秒整改项时间必须是非负秒数，结束时间须在开始时间之后或相同。');
    }
    if (!issue?.trim() || !action?.trim()) throw new Error('每条整改项都需要问题和修改动作。');
    let time = '待定位';
    if (startSec !== undefined) time = endSec === undefined ? `${startSec} s` : `${startSec}–${endSec} s`;
    return `| ${time} | ${cell(priority ?? '建议')} | ${cell(issue)} | ${cell(action)} |`;
  });
  return ['| 时间 | 优先级 | 问题 | 修改动作 |', '| --- | --- | --- | --- |', ...rows].join('\n');
}

function promotionSection(report) {
  const { promotion, promotionGate, trafficLight, hardIssues } = report;
  if (promotionGate?.requested !== true) return '';

  const stop = promotionGate.recommended !== true || trafficLight === 'RED' || Boolean(hardIssues?.length);
  const lines = [
    '## 投流评估',
    '',
    stop ? '**暂缓投流、先改片**' : '**可考虑小额测试**',
    '',
    plainText(promotionGate.reason),
  ];
  if (!stop && promotion) {
    lines.push('', '| 项目 | 设置 |', '| --- | --- |');
    for (const [key, label] of promotionLabels) {
      if (!promotion[key]?.trim()) throw new Error(`投流方案缺少「${label}」。`);
      lines.push(`| ${label} | ${cell(promotion[key])} |`);
    }
  }
  return `\n${lines.join('\n')}\n`;
}

export async function renderReport(
  { reportData, savePath = './douyin_audit_report.md' },
  { workspaceRoot = process.cwd(), signal } = {},
) {
  signal?.throwIfAborted();
  if (typeof reportData?.summary !== 'string' || !reportData.summary.trim()) {
    throw new Error('请先补全报告总评（reportData.summary）。');
  }
  if (/\[\[TODO\]\]|\[TBD\]/i.test(JSON.stringify(reportData))) {
    throw new Error('报告仍含 [[TODO]] 或 [TBD] 占位符，请补全后再保存。');
  }

  const values = {
    summary: plainText(reportData.summary),
    trafficLight: Object.hasOwn(lightLabels, reportData.trafficLight) ? lightLabels[reportData.trafficLight] : '待评估',
    scoreTable: scoreTable(reportData.scores),
    evidence: list(reportData.evidenceNotes, '暂无补充证据说明。'),
    hardIssues: list(reportData.hardIssues, '暂未记录必须整改项。'),
    timeline: timelineTable(reportData.timeline),
    hookRewrite: plainText(reportData.hookRewrite),
    titleOptimization: plainText(reportData.titleOptimization),
    tagOptimization: list(reportData.tagOptimization, '暂无可核实的标签建议。'),
    promotion: promotionSection(reportData),
  };
  const source = await readFile(template, 'utf8');
  const markdown = source.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!Object.hasOwn(values, key)) throw new Error(`报告模板含未定义字段 ${key}。`);
    return values[key];
  }).trimEnd() + '\n';
  if (/\[\[TODO\]\]|\[TBD\]/i.test(markdown)) {
    throw new Error('报告仍含占位符，请补全后再保存。');
  }

  const checkedPath = await resolveReportPath(savePath, workspaceRoot);
  const temporaryPath = join(dirname(checkedPath), `.dsh-douyin-report-${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, markdown, { encoding: 'utf8', flag: 'wx', mode: 0o600, signal });
    signal?.throwIfAborted();
    if (await resolveReportPath(savePath, workspaceRoot) !== checkedPath) {
      throw new Error('报告路径在写入期间发生变化，请重试。');
    }
    await rename(temporaryPath, checkedPath);
  } finally {
    await unlink(temporaryPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return { saved: true, savePath: checkedPath };
}
