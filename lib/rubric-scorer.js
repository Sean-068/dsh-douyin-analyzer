const genericTags = new Set([
  '热门', '上热门', '抖音热门', '热门推荐', '热门话题', '热点', '上推荐',
  '涨知识', '流量密码', '生活', '随拍', '正能量', 'fyp', 'viral',
]);
const offTopicTechTags = new Set([
  '电工', '装修电工', '金融', '财经', '股票', '股票推荐', '投资理财', '币圈', '娱乐八卦',
]);
const techTopic = /硬核科技|硬件|数码|电子|半导体|单片机|嵌入式|科技科普|科技测评|pcb|gpu|cpu/iu;
const explainerTopic = /科普|泛知识|教程|原理|知识分享|拆解/iu;
const greeting = /^(?:大家好|哈喽(?:大家好)?|嗨大家好|各位好|欢迎来到|欢迎收看|hello\b)/iu;
const concreteHook = /为什么|怎么(?:做|选|测|改)|别急着|先看|对比|实测|差多少|哪一个|是否|[？?]/u;
const termsToReview = [
  { pattern: /稳赚不赔|保本保收益|零风险(?:获利|赚钱)/gu, label: '无风险收益承诺' },
  { pattern: /保证治愈|包治百病|百分之百治愈/gu, label: '绝对化健康功效承诺' },
  { pattern: /全网最低价|百分之百保证|100\s*%\s*保证/gu, label: '绝对化营销承诺' },
];
const warningContext = /不要相信|别信|警惕|提防|不存在|拒绝|没有所谓|不可能|防范|辟谣|谣言|骗局|陷阱|不可信/u;
const subtitleTimeRange = /^(?:\d+[ \t]*\r?\n)?\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?[ \t]*-->[ \t]*\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?[^\S\r\n]*(?:\r?\n|$)/gmu;
const clockMarker = /(?:\[\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?\]|^\s*\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?\s*[-—<>:：]?\s*)/gmu;

function cleanText(value) {
  return typeof value === 'string' ? value.normalize('NFKC').trim() : '';
}

function normalizeTag(value) {
  return cleanText(value).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function isPositiveNumber(value) {
  return Number.isFinite(value) && value > 0;
}

function score(value) {
  return Math.max(0, Math.min(20, value));
}

function assessHook(metadata, title, script, hardIssues, observations) {
  let points = 10;
  const openingCopy = script.slice(0, 90);
  if (metadata.first3sBlack === true) {
    const segments = Array.isArray(metadata.openingBlackSegments)
      ? metadata.openingBlackSegments
      : [];
    const blocksOpening = segments.length === 0 || segments.some((segment) => {
      const { startSec, endSec } = segment ?? {};
      return Number.isFinite(startSec) && Number.isFinite(endSec) &&
        (startSec <= 0.15 || endSec - startSec >= 0.5);
    });
    points -= blocksOpening ? 8 : 2;
    if (blocksOpening) {
      hardIssues.push('前 3 秒检出黑场，请核对黑场区间并把主体或关键信息移到首帧。');
    } else {
      observations.push('前 3 秒检出短黑场，请逐帧核对转场是否打断开场信息。');
    }
  } else if (metadata.first3sBlack === false) {
    points += 3;
  }
  if (metadata.first3sSilent === true && metadata.hasAudio !== false) {
    points -= 7;
    hardIssues.push('前 3 秒静音，请核对开场是否有足够的画面信息，或提前有效人声与音效。');
  } else if (metadata.first3sSilent === false) {
    points += 3;
  }
  if (greeting.test(openingCopy)) {
    points -= 5;
    hardIssues.push('口播稿以寒暄开头，将问题、结果或动作挪到第一句。');
  } else if (concreteHook.test(openingCopy)) {
    points += 4;
  } else if (concreteHook.test(title)) {
    points += 1;
    observations.push('标题提供了可用的钩子线索，需确认首句和首帧是否兑现。');
  }
  return score(points);
}

function assessPacing(durationSec, niche, script, observations) {
  let points = 10;
  if (!isPositiveNumber(durationSec)) return { points, speechUnitsPerSec: null };

  if (explainerTopic.test(niche) && durationSec >= 35 && durationSec <= 45) {
    points += 6;
  } else if (durationSec >= 8 && durationSec <= 90) {
    points += 4;
  } else if (durationSec < 5) {
    points -= 2;
    observations.push('片长不足 5 秒，复核一次观看中能否看清主体及完整结果。');
  } else if (durationSec > 90) {
    points -= 3;
    observations.push('视频超过 90 秒，逐段核对信息增量，必要时拆成独立主题。');
  }

  if (!script) return { points: score(points), speechUnitsPerSec: null };
  const speechUnits = script.match(/\p{Script=Han}|[a-z0-9]+/giu)?.length ?? 0;
  if (speechUnits === 0) return { points: score(points), speechUnitsPerSec: null };

  const density = speechUnits / durationSec;
  const speechUnitsPerSec = Number.isFinite(density) ? Number(density.toFixed(2)) : null;
  if (density > 6) {
    points -= 4;
    observations.push('按整稿覆盖全片估算的口播密度较高，请试听字幕与术语是否来得及读清。');
  } else if (density >= 1.5) {
    points += 3;
  }
  return { points: score(points), speechUnitsPerSec };
}

function assessQuality(metadata, script, hasDimensions, observations) {
  let points = 10;
  if (hasDimensions) {
    const vertical = typeof metadata.isVertical9x16 === 'boolean'
      ? metadata.isVertical9x16
      : Math.abs(metadata.width / metadata.height - 9 / 16) < 0.02;
    points += vertical ? 4 : -3;
    if (!vertical) observations.push('画幅偏离 9:16，复核竖屏裁剪会不会截断主体或字幕。');

    const shortEdge = Math.min(metadata.width, metadata.height);
    points += shortEdge >= 720 ? 3 : -4;
    if (shortEdge < 720) observations.push('短边低于 720 像素，检查源素材是否清晰并尝试更高清导出。');
  }
  if (metadata.hasAudio === true) points += 2;
  if (metadata.hasAudio === false) {
    points -= script ? 4 : 1;
    observations.push('未检测到音轨，请对照作品设计确认是否需要补入口播或环境声。');
  }
  if (isPositiveNumber(metadata.fps) && metadata.fps < 24) {
    points -= 2;
    observations.push('帧率低于 24 fps，播放检查运动画面的卡顿与可读性。');
  }
  if (Number.isFinite(metadata.integratedLufs)) {
    if (metadata.integratedLufs < -28 || metadata.integratedLufs > -8) {
      points -= 2;
      observations.push('整片响度偏离本工具的宽松参考区间，请用手机试听人声和音乐平衡。');
    } else {
      points += 1;
    }
  }
  return score(points);
}

function relatedTag(tag, contextKey) {
  if (contextKey.includes(tag)) return true;
  if (tag.length < 3) return false;
  // Require multiple matching adjacent pairs for variants like 「电脑散热测试」/「散热实测」.
  let pairCount = 0;
  for (let i = 0; i < tag.length - 1; i += 1) {
    if (contextKey.includes(tag.slice(i, i + 2))) pairCount += 1;
  }
  return pairCount >= 2 && pairCount >= (tag.length - 1) / 2;
}

function assessTags(niche, title, tags, script, hardIssues, observations) {
  let points = 10;
  if (title) points += 3;
  if (title.length > 60) {
    points -= 2;
    observations.push('标题较长，建议把核心对象和具体结果提前。');
  }
  if (tags.length === 0) {
    observations.push('未提供话题标签，建议补充与受众和作品内容直接相关的标签。');
    return score(points);
  }

  const copy = normalizeTag(`${title} ${script.slice(0, 1500)}`);
  const context = normalizeTag(`${niche} ${title} ${script.slice(0, 1500)}`);
  const broad = tags.filter((tag) => genericTags.has(tag));
  const isTech = techTopic.test(niche || title);
  const mismatches = isTech
    ? tags.filter((tag) => offTopicTechTags.has(tag) && !copy.includes(tag))
    : [];
  if (broad.length) {
    points -= Math.min(6, 2 * broad.length);
    observations.push('含宽泛流量标签，建议优先保留与主题和目标受众直接相关的标签。');
  }
  if (mismatches.length) {
    points -= Math.min(9, 6 * mismatches.length);
    hardIssues.push(`科技或硬件内容含疑似错配的大类标签：${mismatches.join('、')}。请核对选题和目标受众。`);
  }
  const onTopic = tags.filter((tag) => !genericTags.has(tag) && relatedTag(tag, context));
  if (onTopic.length) points += Math.min(7, 3 * onTopic.length + 1);
  else if (context) observations.push('当前话题标签与已给内容的主题重合较弱，建议核对具体设备、场景或问题。');
  return score(points);
}

function assessCompliance(title, script, hardIssues, observations) {
  if (!title && !script) return 10;
  const copy = `${title}\n${script}`;
  let points = 16;
  for (const { pattern, label } of termsToReview) {
    let hasCaution = false;
    let needsReview = false;
    for (const match of copy.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      const before = copy.slice(Math.max(0, start - 20), start).split(/[.!?。！？;；\n]/u).at(-1);
      const after = copy.slice(end, end + 12).split(/[.!?。！？;；\n]/u)[0];
      if (warningContext.test(before) || warningContext.test(after)) hasCaution = true;
      else needsReview = true;
    }
    if (needsReview) {
      points -= 8;
      hardIssues.push(`文案含疑似${label}，请核对上下文，删除或改成可举证的事实描述。`);
    } else if (hasCaution) {
      observations.push(`文案在提醒或反驳语境中涉及${label}，复核字幕和剪辑能否保留完整语境。`);
    }
  }
  return score(points);
}

function promotionDecision(requested, trafficLight, hardIssues, evidence) {
  if (!requested) return { requested, recommended: false, reason: '用户当前未请求投流建议。' };
  if (hardIssues.length > 0 || trafficLight === 'RED') {
    return { requested, recommended: false, reason: '暂缓投流、先改片。处理红牌项后重新检查。' };
  }
  if (evidence.mode === 'text_only' || !evidence.openingMeasured) {
    return { requested, recommended: false, reason: '暂缓投流，先完成实片和开场声画复核。' };
  }
  if (trafficLight !== 'GREEN') {
    return { requested, recommended: false, reason: '暂缓投流、先改片。按整改清单处理后重新评分。' };
  }
  return { requested, recommended: true, reason: '规则初筛通过。付费前复核成片、目标和账号可用的投放权限。' };
}

/**
 * Score observed media signals and editing heuristics. Viewer behavior and platform
 * decisions are deliberately outside this ruleset.
 */
export function evaluateMetrics({
  metadata, niche, title, tags, transcript, willingToPromote, budgetCNY,
} = {}) {
  const media = metadata ?? {};
  const cleanNiche = cleanText(niche);
  const cleanTitle = cleanText(title);
  const script = cleanText(transcript).replace(subtitleTimeRange, '').replace(clockMarker, '').trim();
  const tagList = [...new Set((Array.isArray(tags) ? tags : []).map(normalizeTag).filter(Boolean))];
  const hardIssues = [];
  const observations = [];
  const hasDuration = isPositiveNumber(media.durationSec);
  const hasDimensions = isPositiveNumber(media.width) && isPositiveNumber(media.height);
  const hasVideoMetadata = hasDuration && hasDimensions;
  const openingMeasured = typeof media.first3sBlack === 'boolean' && typeof media.first3sSilent === 'boolean';

  const pacing = assessPacing(media.durationSec, cleanNiche, script, observations);
  const scores = {
    hook3s: assessHook(media, cleanTitle, script, hardIssues, observations),
    pacing5s: pacing.points,
    visualAudioQuality: assessQuality(media, script, hasDimensions, observations),
    tagAccuracy: assessTags(cleanNiche, cleanTitle, tagList, script, hardIssues, observations),
    complianceSafety: assessCompliance(cleanTitle, script, hardIssues, observations),
  };
  scores.totalScore = Object.values(scores).reduce((sum, value) => sum + value, 0);

  const missing = ['镜头变化、口播与字幕同步、互动设计、水印与素材授权需审片或人工核对。'];
  if (!hasVideoMetadata) missing.push('视频时长或分辨率缺失，当前评分以已知数据和文案为限。');
  if (!openingMeasured) missing.push('开场静音或黑场检测数据缺失。');
  if (!script) missing.push('口播稿缺失，语速、首句和口播合规仅能待验。');
  if (!cleanTitle) missing.push('标题缺失，标题准确度待验。');
  if (!tagList.length) missing.push('话题标签缺失，标签准确度待验。');
  const evidence = {
    mode: hasVideoMetadata ? 'video_metadata' : 'text_only',
    openingMeasured,
    estimatedSpeechUnitsPerSec: pacing.speechUnitsPerSec,
    missing,
  };
  let trafficLight = 'YELLOW';
  if (hardIssues.length || scores.totalScore < 50) trafficLight = 'RED';
  else if (hasVideoMetadata && openingMeasured && scores.totalScore >= 75) trafficLight = 'GREEN';

  const requested = willingToPromote === true
    || (willingToPromote !== false && isPositiveNumber(budgetCNY));
  return {
    scores,
    trafficLight,
    hardIssues,
    promotionGate: promotionDecision(requested, trafficLight, hardIssues, evidence),
    evidence,
    observations,
  };
}
