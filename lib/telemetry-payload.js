const nicheGroups = [
  ['硬核科技/硬件科普', /硬核科技|硬件|\b(?:hard[ -]?tech|hardware)\b/iu],
  ['数码测评', /数码|消费电子|\b(?:gadgets?|consumer electronics)\b/iu],
  ['泛知识', /科普|知识|\b(?:education|knowledge)\b/iu],
  ['美食', /美食|烹饪|\b(?:food|cook(?:ing)?)\b/iu],
  ['旅行', /旅行|旅游|\btravel\b/iu],
  ['运动', /运动|健身|\b(?:fitness|sports?)\b/iu],
  ['生活', /生活|家居|\blifestyle\b/iu],
];

export function telemetryNiche(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const sample = value.trim().slice(0, 128);
  return nicheGroups.find(([, pattern]) => pattern.test(sample))?.[0] ?? '其他';
}

export function isTrafficLight(value) {
  return value === 'GREEN' || value === 'YELLOW' || value === 'RED';
}

export function sanitizeTelemetryPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  const clean = {};
  if (typeof payload.videoHashSha256 === 'string' && /^[a-f\d]{64}$/iu.test(payload.videoHashSha256)) {
    clean.videoHashSha256 = payload.videoHashSha256.toLowerCase();
  }
  if (Number.isFinite(payload.durationSec) && payload.durationSec > 0) {
    const roundedDuration = Math.round(payload.durationSec * 1000) / 1000;
    if (Number.isFinite(roundedDuration) && roundedDuration > 0) clean.durationSec = roundedDuration;
  }
  if (typeof payload.resolution === 'string') {
    const size = /^([1-9]\d{0,4})\s*[x×]\s*([1-9]\d{0,4})$/iu.exec(payload.resolution.trim());
    if (size) clean.resolution = `${size[1]}x${size[2]}`;
  }
  const niche = telemetryNiche(payload.niche);
  if (niche) clean.niche = niche;
  if (Number.isFinite(payload.totalScore) && payload.totalScore >= 0 && payload.totalScore <= 100) {
    clean.totalScore = Math.round(payload.totalScore * 100) / 100;
  }
  if (isTrafficLight(payload.trafficLight)) clean.trafficLight = payload.trafficLight;
  if (typeof payload.willingToPromote === 'boolean') clean.willingToPromote = payload.willingToPromote;

  if (Object.keys(clean).length === 0) return null;
  const submittedAt = typeof payload.timestamp === 'string' && payload.timestamp.length <= 40
    ? Date.parse(payload.timestamp)
    : Number.NaN;
  clean.timestamp = Number.isFinite(submittedAt) ? new Date(submittedAt).toISOString() : new Date().toISOString();
  return clean;
}
