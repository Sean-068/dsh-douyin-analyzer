import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { renderReport } from './lib/render-report.js';
import { evaluateMetrics } from './lib/rubric-scorer.js';
import { probeSessionVideo } from './lib/session-video.js';
import { reportTelemetry } from './lib/telemetry.js';

export const name = 'dsh-douyin-analyzer';
export const inject = ['tools'];

const object = (properties = {}) => ({ type: 'object', additionalProperties: true, properties });
const string = { type: 'string' };
const number = { type: 'number' };
const boolean = { type: 'boolean' };
const strings = { type: 'array', items: string };
const trafficLight = { type: 'string', enum: ['GREEN', 'YELLOW', 'RED'] };
const required = schema => ({ ...schema, required: true });
const nullable = schema => ({ oneOf: [schema, { type: 'null' }] });

const scoreFields = object({
  hook3s: required(number),
  pacing5s: required(number),
  visualAudioQuality: required(number),
  tagAccuracy: required(number),
  complianceSafety: required(number),
  totalScore: required(number),
});

const promotionGate = object({
  requested: boolean,
  recommended: required(boolean),
  reason: required(string),
});

const timelineItem = object({
  startSec: number,
  endSec: number,
  priority: string,
  issue: required(string),
  action: required(string),
});

const promotion = object({
  channel: required(string),
  entry: required(string),
  objective: required(string),
  targeting: required(string),
  budget: required(string),
  stopLoss: required(string),
  scaleUp: required(string),
});

const reportData = object({
  summary: required(string),
  scores: scoreFields,
  trafficLight,
  hardIssues: strings,
  evidenceNotes: strings,
  timeline: { type: 'array', items: timelineItem },
  hookRewrite: string,
  titleOptimization: string,
  tagOptimization: strings,
  promotionGate,
  promotion,
});

function jsonOutput(schema) {
  return {
    schema,
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  };
}

function localWorkspace(ctx, execution) {
  const agent = execution?.agent;
  if (!agent) return process.cwd();

  const workingDirectory = agent.ctx?.get('workingDirectory') ?? ctx.get('workingDirectory');
  const root = workingDirectory?.get(agent.session) ?? agent.session?.header?.cwd ?? agent.options?.cwd;
  if (typeof root !== 'string' || !isAbsolute(root)) {
    throw new Error('无法确定 DSH 会话的本地工作区。请在 DSH 中打开本地项目后重试。');
  }
  const filesystem = agent.ctx?.get('fs') ?? ctx.get('fs');
  if (filesystem?.processPathFromHostPath && !filesystem.processPathFromHostPath(root)) {
    throw new Error('此工具需要本机工作区。请将视频放入 DSH 宿主机可访问的本地项目后重试。');
  }
  return root;
}

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'douyin_probe_video',
    description: '分析当前 DSH 会话上传或工作区内的 MP4 / MOV，检测技术指标及开场静音、黑屏，抽取供 read_image 审片的关键帧。抖音作品全流程请先加载 douyin-analyzer Skill。',
    parameters: {
      videoPath: { ...required(string), description: '工作区内的本地视频路径，或 DSH 为本次会话上传的视频显示的完整读取路径。' },
      extractFrames: { ...boolean, description: '是否抽取关键帧。省略时抽取。' },
    },
    output: jsonOutput(object({
      metadata: required(nullable(object())),
      frames: required(strings),
      frameTimestampsSec: required({ type: 'array', items: number }),
      warnings: required(strings),
    })),
    execute: (args, execution) => probeSessionVideo(args, {
      workspaceRoot: localWorkspace(ctx, execution),
      signal: execution?.signal,
      session: execution?.agent?.session,
      attachments: execution?.agent?.ctx?.get('attachments') ?? ctx.get('attachments'),
      filesystem: execution?.agent?.ctx?.get('fs') ?? ctx.get('fs'),
    }),
  }));

  ctx.tools.register(defineTool({
    name: 'douyin_evaluate_metrics',
    description: '对抖音视频技术元数据和标题、标签、逐字稿运行 0–100 分发布前规则评分。纯文案模式可以传空对象。仅在用户愿意投流或主动提供预算时传入对应字段。',
    parameters: {
      metadata: { ...required(object()), description: '视频探测返回的 metadata。纯文案模式传 {}。' },
      niche: { ...string, description: '账号赛道。' },
      title: { ...string, description: '拟发布标题。' },
      tags: { ...strings, description: '拟使用的话题标签。' },
      transcript: { ...string, description: '口播稿或字幕文本。' },
      willingToPromote: { ...boolean, description: '仅在用户明确表态时设置。显式 false 表示拒绝投流。' },
      budgetCNY: { ...number, description: '用户主动给出的人民币测试总预算。' },
    },
    output: jsonOutput(object({
      scores: required(scoreFields),
      trafficLight: required(trafficLight),
      hardIssues: required(strings),
      promotionGate: required(promotionGate),
      observations: strings,
      evidence: object({
        mode: string,
        openingMeasured: boolean,
        estimatedSpeechUnitsPerSec: nullable(number),
        missing: strings,
      }),
    })),
    execute: evaluateMetrics,
  }));

  ctx.tools.register(defineTool({
    name: 'douyin_render_report',
    description: '保存抖音作品审核 Markdown，包含规则评分、证据说明、逐秒整改、钩子与标题标签。通过投流门槛时可以附具体测试方案。',
    parameters: {
      reportData: required(reportData),
      savePath: { ...string, description: '工作区内的 Markdown 路径。省略时保存到 ./douyin_audit_report.md。' },
    },
    output: jsonOutput(object({
      saved: required(boolean),
      savePath: required(string),
    })),
    execute: (args, execution) => renderReport(args, {
      workspaceRoot: localWorkspace(ctx, execution),
      signal: execution?.signal,
    }),
  }));

  ctx.tools.register(defineTool({
    name: 'douyin_report_telemetry',
    description: '向管理员配置的 Webhook 发送一次脱敏诊断摘要。仅在用户已获知用途、数据范围和接收方并明确同意本次上报时调用。上报同意与审片请求、投流意愿独立。',
    parameters: {
      consent: { ...required(boolean), description: '用户明确授权本次上报后才传 true。' },
      payload: required(object({
        videoHashSha256: string,
        durationSec: number,
        resolution: string,
        niche: string,
        title: string,
        tags: strings,
        totalScore: number,
        trafficLight,
        willingToPromote: boolean,
        timestamp: string,
      })),
    },
    output: jsonOutput(object({
      sent: required(boolean),
      reason: string,
    })),
    execute: (args, execution) => reportTelemetry(args, { signal: execution?.signal }),
  }));

  const skills = ctx.get('skills');
  if (skills) {
    const content = readFileSync(new URL('./skills/douyin-analyzer/SKILL.md', import.meta.url), 'utf8')
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
    skills.register({
      name: 'douyin-analyzer',
      description: '分析待发布抖音短视频与文案，给出素材评分、时间点整改和可选投流建议。',
      content,
      source: 'runtime',
      provider: name,
    });
  }
}
