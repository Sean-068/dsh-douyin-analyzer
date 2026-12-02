import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, realpath, rm, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { resolveVideoPath } from './path-guard.js'

const run = promisify(execFile)
const openingSeconds = 3
const mediaInput = ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0']
const probeFields = [
  'format=duration',
  'stream=index,codec_type,codec_name,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate,bit_rate,duration',
  'stream_disposition=attached_pic,default',
  'stream_side_data=rotation',
  'stream_tags=rotate',
].join(':')

function installationWarning(tool) {
  return `找不到 ${tool}。请从 https://ffmpeg.org/download.html 安装 FFmpeg（含 ffprobe），将其 bin 目录加入 PATH 并重启 DSH。当前可继续做纯文案或脚本分析。`
}

async function findExecutable(command) {
  const executable = process.platform === 'win32' ? `${command}.exe` : command
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, '$1')
    if (!path.isAbsolute(directory)) continue

    const candidate = path.join(directory, executable)
    try {
      await access(candidate, constants.X_OK)
      if ((await stat(candidate)).isFile()) return candidate
    } catch {
      // Keep searching the explicitly configured PATH directories.
    }
  }
  return null
}

function runTool(executable, args, { timeout = 30_000, signal } = {}) {
  return run(executable, args, { timeout, signal, maxBuffer: 1024 * 1024, windowsHide: true })
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function positive(value) {
  const number = numberOrNull(value)
  return number > 0 ? number : null
}

function frameRate(rate) {
  const [numerator, denominator] = String(rate).split('/').map(Number)
  return positive(numerator / denominator)
}

function gcd(left, right) {
  while (right !== 0) [left, right] = [right, left % right]
  return left
}

function getDimensions(video) {
  let width = positive(video.width)
  let height = positive(video.height)
  if (!width || !height) throw new Error('无法读取有效的视频分辨率。')

  const [sarWidth, sarHeight] = String(video.sample_aspect_ratio).split(':').map(Number)
  let displayWidth = width * (sarWidth > 0 && sarHeight > 0 ? sarWidth : 1)
  let displayHeight = height * (sarWidth > 0 && sarHeight > 0 ? sarHeight : 1)
  const rotation = video.side_data_list?.find((sideData) => Number.isFinite(sideData.rotation))?.rotation
    ?? numberOrNull(video.tags?.rotate) ?? 0
  if (Math.abs(rotation) % 180 === 90) {
    [width, height, displayWidth, displayHeight] = [height, width, displayHeight, displayWidth]
  }
  const divisor = gcd(displayWidth, displayHeight)
  return {
    width,
    height,
    aspectRatio: `${displayWidth / divisor}:${displayHeight / divisor}`,
    isVertical9x16: Math.abs(displayWidth / displayHeight / (9 / 16) - 1) <= 0.01,
  }
}

function round(value, digits = 3) {
  return Number(value.toFixed(digits))
}

function clipOpeningSegments(segments, limit) {
  return segments
    .map(({ startSec, endSec }) => ({ startSec: round(Math.max(startSec, 0)), endSec: round(Math.min(endSec, limit)) }))
    .filter(({ startSec, endSec }) => startSec < endSec)
}

async function inspectOpeningVideo(ffmpeg, input, stream, limit, signal) {
  const { stderr } = await runTool(ffmpeg, [
    '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', ...mediaInput, '-t', String(limit), '-i', input,
    '-map', `0:${stream}`, '-an', '-vf', 'blackdetect=d=0.25:pic_th=0.98:pix_th=0.10', '-f', 'null', '-',
  ], { signal })
  const segments = [...stderr.matchAll(/^\[\w*blackdetect\w* @ \S+\]\s+black_start:\s*(\S+)\s+black_end:\s*(\S+)/gm)]
    .map((match) => ({ startSec: Number(match[1]), endSec: Number(match[2]) }))
  const openingBlackSegments = clipOpeningSegments(segments, limit)
  return { first3sBlack: openingBlackSegments.length > 0, openingBlackSegments }
}

async function inspectAudio(ffmpeg, input, stream, limit, signal) {
  const filters = `aresample=async=1:first_pts=0,apad=whole_dur=${limit},silencedetect=n=-45dB:d=0.20,ebur128=framelog=verbose`
  const { stderr } = await runTool(ffmpeg, [
    '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', ...mediaInput, '-i', input,
    '-map', `0:${stream}`, '-vn', '-af', filters, '-f', 'null', '-',
  ], { signal, timeout: 120_000 })
  const segments = []
  let silenceStart = null
  for (const match of stderr.matchAll(/^\[\w*silencedetect\w* @ \S+\]\s+silence_(start|end):\s*(\S+)/gm)) {
    const time = Number(match[2])
    if (!Number.isFinite(time)) continue
    if (match[1] === 'start') {
      silenceStart = time
    } else if (silenceStart !== null) {
      segments.push({ startSec: silenceStart, endSec: time })
      silenceStart = null
    }
  }
  if (silenceStart !== null) segments.push({ startSec: silenceStart, endSec: limit })

  const openingSilenceSegments = clipOpeningSegments(segments, limit)
  const silenceSeconds = openingSilenceSegments.reduce((total, segment) => total + segment.endSec - segment.startSec, 0)
  const summary = stderr.split('Integrated loudness:').at(-1)
  const integratedLufs = numberOrNull(summary.match(/\bI:\s+(-?[\d.]+)\s+LUFS/)?.[1])
  return { first3sSilent: silenceSeconds >= limit * 0.95, openingSilenceSegments, integratedLufs }
}

async function extractKeyFrames(ffmpeg, input, stream, duration, workspaceRoot, result, signal) {
  const lastSeconds = duration !== null ? Math.max(0, duration - 2) : 0
  const candidates = duration !== null ? [0, 1, 2, 3, 5, duration / 2, lastSeconds] : [0]
  const timestamps = [...new Set(candidates.map((time) => round(time)))].sort((a, b) => a - b)
    .filter((time) => duration === null || time < duration)

  const workspace = await realpath(path.resolve(workspaceRoot))
  const directory = await mkdtemp(path.join(workspace, '.dsh-douyin-frames-'))
  try {
    for (const [index, time] of timestamps.entries()) {
      signal?.throwIfAborted()
      const output = path.join(directory, `frame-${String(index + 1).padStart(2, '0')}.png`)
      try {
        await runTool(ffmpeg, [
          '-hide_banner', '-nostdin', '-loglevel', 'error', ...mediaInput, '-ss', String(time), '-i', input,
          '-map', `0:${stream}`, '-frames:v', '1', '-an',
          '-vf', "scale=w='min(1440,iw)':h='min(1440,ih)':force_original_aspect_ratio=decrease",
          '-c:v', 'png', '-update', '1', output,
        ], { signal })
        if ((await stat(output)).size === 0) throw new Error('empty frame')
        result.frames.push(output)
        result.frameTimestampsSec.push(time)
      } catch {
        await rm(output, { force: true }).catch(() => {})
        signal?.throwIfAborted()
        result.warnings.push(`无法提取 ${time} 秒关键帧，请核对原片。`)
      }
    }
  } finally {
    if (signal?.aborted) {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    } else if (!result.frames.length) {
      await rmdir(directory).catch(() => {})
    }
  }
}

export async function probeVideo(
  { videoPath, extractFrames = true },
  { workspaceRoot = process.cwd(), signal } = {},
) {
  signal?.throwIfAborted()
  const input = await resolveVideoPath(videoPath, workspaceRoot)
  const result = { metadata: null, frames: [], frameTimestampsSec: [], warnings: [] }
  const [ffprobe, ffmpeg] = await Promise.all([findExecutable('ffprobe'), findExecutable('ffmpeg')])
  signal?.throwIfAborted()
  if (!ffprobe) {
    result.warnings.push(installationWarning('ffprobe'))
    return result
  }

  let data
  try {
    const { stdout } = await runTool(ffprobe, [
      '-v', 'error', ...mediaInput, '-show_entries', probeFields, '-of', 'json', input,
    ], { signal, timeout: 15_000 })
    data = JSON.parse(stdout)
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'ENOENT') {
      result.warnings.push(installationWarning('ffprobe'))
      return result
    }
    throw new Error('无法读取视频，文件可能损坏、格式不受支持或探测超时。请确认它是可播放的 MP4 或 MOV。')
  }

  const video = data.streams?.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
  if (!video) throw new Error('文件中没有可分析的视频轨道。')
  const audioStreams = data.streams.filter((stream) => stream.codec_type === 'audio')
  const audio = audioStreams.find((stream) => stream.disposition?.default) ?? audioStreams[0]
  const duration = positive(data.format?.duration) ?? positive(video.duration)
  const durationSec = duration === null ? null : round(duration, 6)
  const limit = Math.min(openingSeconds, duration ?? openingSeconds)
  const fps = frameRate(video.avg_frame_rate) ?? frameRate(video.r_frame_rate)
  const bitrate = positive(video.bit_rate)
  const metadata = {
    fileName: path.basename(input),
    fileSizeMB: round((await stat(input)).size / 1_000_000),
    durationSec,
    ...getDimensions(video),
    fps: fps === null ? null : round(fps),
    videoBitrateKbps: bitrate === null ? null : round(bitrate / 1000),
    audioCodec: audio?.codec_name ?? null,
    hasAudio: Boolean(audio),
    first3sSilent: audio ? null : true,
    first3sBlack: null,
    integratedLufs: null,
    openingSilenceSegments: audio ? null : [{ startSec: 0, endSec: round(limit, 6) }],
    openingBlackSegments: null,
  }
  result.metadata = metadata

  if (!metadata.isVertical9x16) result.warnings.push('画幅偏离 9:16，请在竖屏信息流预览裁切效果。')
  if (Math.min(metadata.width, metadata.height) < 720) result.warnings.push('视频短边低于 720 像素，请检查细节和字幕可读性。')
  if (durationSec > 90) result.warnings.push('视频超过 90 秒，请评估信息密度和中段留存。')
  if (!audio) result.warnings.push('未检测到音轨。')
  if (!ffmpeg) {
    result.warnings.push(installationWarning('ffmpeg'))
    return result
  }

  const [opening, sound] = await Promise.allSettled([
    inspectOpeningVideo(ffmpeg, input, video.index, limit, signal),
    audio ? inspectAudio(ffmpeg, input, audio.index, limit, signal) : undefined,
  ])
  signal?.throwIfAborted()
  if (opening.status === 'fulfilled') Object.assign(metadata, opening.value)
  else result.warnings.push('无法测量开头黑屏，请人工检查前 3 秒。')
  if (sound.status === 'fulfilled') Object.assign(metadata, sound.value)
  else result.warnings.push('无法测量静音和 LUFS，请检查音轨或手动审听。')
  if (audio && metadata.first3sSilent) result.warnings.push('开头约 3 秒几乎全程静音。')
  if (metadata.first3sBlack) result.warnings.push('开头 3 秒内检测到近乎全黑的画面。')

  if (extractFrames) {
    try {
      await extractKeyFrames(ffmpeg, input, video.index, duration, workspaceRoot, result, signal)
    } catch {
      signal?.throwIfAborted()
      result.warnings.push('无法创建关键帧分析目录，请检查工作区的写入权限。')
    }
  }
  signal?.throwIfAborted()
  return result
}
