import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateMetrics } from '../lib/rubric-scorer.js';

const video = {
  durationSec: 40,
  width: 1080,
  height: 1920,
  isVertical9x16: true,
  fps: 30,
  hasAudio: true,
  first3sSilent: false,
  first3sBlack: false,
  integratedLufs: -16,
};

const hardwareReview = {
  metadata: video,
  niche: '硬件科普',
  title: '满转还降频？CPU 散热实测',
  tags: ['#硬件科普', '#CPU', '#散热实测'],
  transcript: '为什么风扇满转，处理器还是降频？先看同一颗处理器在两组转速下的温度和功耗。我们保持负载、室温和测试时长一致，记录每次结果，再核对风道方向。最后看两条曲线的不同点。',
};

test('scores five bounded dimensions and only recommends promotion when requested', () => {
  const result = evaluateMetrics(hardwareReview);
  const { totalScore, ...dimensions } = result.scores;
  assert.deepEqual(Object.keys(dimensions), [
    'hook3s', 'pacing5s', 'visualAudioQuality', 'tagAccuracy', 'complianceSafety',
  ]);
  assert.ok(Object.values(dimensions).every((value) => Number.isInteger(value) && value >= 0 && value <= 20));
  assert.equal(totalScore, Object.values(dimensions).reduce((sum, value) => sum + value, 0));
  assert.equal(result.trafficLight, 'GREEN');
  assert.deepEqual(result.hardIssues, []);
  assert.equal(result.promotionGate.requested, false);
  assert.equal(result.promotionGate.recommended, false);
  assert.equal(evaluateMetrics({ ...hardwareReview, willingToPromote: true }).promotionGate.recommended, true);
  assert.equal(evaluateMetrics({ ...hardwareReview, budgetCNY: 100 }).promotionGate.recommended, true);
  assert.equal(evaluateMetrics({
    ...hardwareReview, willingToPromote: false, budgetCNY: 100,
  }).promotionGate.requested, false);
  for (const budgetCNY of [0, -10, Infinity, '100']) {
    assert.equal(evaluateMetrics({ ...hardwareReview, budgetCNY }).promotionGate.requested, false);
  }
});

test('fails the promotion gate for opening black, silence and off-topic labels', () => {
  const result = evaluateMetrics({
    ...hardwareReview,
    metadata: { ...video, first3sBlack: true, first3sSilent: true },
    tags: ['#热门', '#股票推荐'],
    transcript: '[00:00] 大家好，欢迎收看。今天我们做个散热测试。',
    budgetCNY: 100,
  });
  assert.equal(result.trafficLight, 'RED');
  assert.ok(result.hardIssues.some((issue) => issue.includes('黑场')));
  assert.ok(result.hardIssues.some((issue) => issue.includes('静音')));
  assert.ok(result.hardIssues.some((issue) => issue.includes('寒暄')));
  assert.ok(result.hardIssues.some((issue) => issue.includes('错配')));
  assert.equal(result.promotionGate.recommended, false);
  assert.match(result.promotionGate.reason, /暂缓投流、先改片/u);
});

test('a brief later black frame is distinguished from a black opening', () => {
  const result = evaluateMetrics({
    ...hardwareReview,
    metadata: {
      ...video,
      first3sBlack: true,
      openingBlackSegments: [null, { startSec: 2.5, endSec: 2.8 }],
    },
  });
  assert.ok(result.observations.some((issue) => issue.includes('短黑场')));
  assert.ok(result.hardIssues.every((issue) => !issue.includes('黑场')));
});

test('flags absolute promises and retains context for anti-fraud copy', () => {
  const promise = evaluateMetrics({ ...hardwareReview, title: '买它稳赚不赔！' });
  const warning = evaluateMetrics({ ...hardwareReview, title: '警惕「稳赚不赔」骗局' });
  assert.equal(promise.trafficLight, 'RED');
  assert.ok(promise.hardIssues.some((issue) => issue.includes('无风险收益承诺')));
  assert.equal(warning.trafficLight, 'GREEN');
  assert.ok(warning.hardIssues.every((issue) => !issue.includes('无风险收益承诺')));
  assert.ok(warning.observations.some((issue) => issue.includes('反驳语境')));
});

test('text-only and partial probe modes stay provisional and leave decoded facts unknown', () => {
  const textOnly = evaluateMetrics({ ...hardwareReview, metadata: null, budgetCNY: 100 });
  assert.equal(textOnly.evidence.mode, 'text_only');
  assert.equal(textOnly.evidence.estimatedSpeechUnitsPerSec, null);
  assert.equal(textOnly.trafficLight, 'YELLOW');
  assert.equal(textOnly.promotionGate.recommended, false);
  assert.ok(textOnly.hardIssues.every((issue) => !/静音|黑场/u.test(issue)));

  const incompleteProbe = evaluateMetrics({
    ...hardwareReview,
    metadata: { ...video, first3sBlack: null, first3sSilent: null, integratedLufs: null },
    willingToPromote: true,
  });
  assert.equal(incompleteProbe.evidence.mode, 'video_metadata');
  assert.equal(incompleteProbe.evidence.openingMeasured, false);
  assert.equal(incompleteProbe.trafficLight, 'YELLOW');
  assert.equal(incompleteProbe.promotionGate.recommended, false);
});

test('subtitles with SRT timing still expose a slow spoken opening', () => {
  const result = evaluateMetrics({
    ...hardwareReview,
    transcript: '1\r\n00:00:00,000 --> 00:00:03,200\r\n大家好。\r\n\r\n2\r\n00:00:03,200 --> 00:00:05,000\r\n开始做实测。',
  });
  assert.ok(result.hardIssues.some((issue) => issue.includes('寒暄')));
  assert.equal(result.evidence.estimatedSpeechUnitsPerSec, 0.2);
});

test('reports measurable quality and speech density issues using the provided media', () => {
  const result = evaluateMetrics({
    ...hardwareReview,
    metadata: {
      ...video, width: 640, height: 360, isVertical9x16: false, fps: 18, integratedLufs: -38,
    },
    transcript: '温度变化导致系统降频。'.repeat(40),
  });
  assert.ok(result.scores.visualAudioQuality < evaluateMetrics(hardwareReview).scores.visualAudioQuality);
  for (const signal of ['9:16', '720', '24 fps', '响度', '口播密度']) {
    assert.ok(result.observations.some((issue) => issue.includes(signal)));
  }
});
