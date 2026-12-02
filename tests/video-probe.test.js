import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { probeSessionVideo } from '../lib/session-video.js'
import { probeVideo } from '../lib/video-probe.js'

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-probe-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return realpath(root)
}

test('missing ffprobe falls back to text analysis with installation guidance', async (t) => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'clip.mp4'), '')
  const originalPath = process.env.PATH
  process.env.PATH = root
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
  })

  const result = await probeVideo({ videoPath: './clip.mp4' }, { workspaceRoot: root })
  assert.equal(result.metadata, null)
  assert.deepEqual(result.frames, [])
  assert.match(result.warnings.join('\n'), /ffprobe.*PATH.*纯文案/)
})

test('reports an aborted probe to the host', async () => {
  const signal = AbortSignal.abort()
  await assert.rejects(probeVideo({ videoPath: 'clip.mp4' }, { signal }), { name: 'AbortError' })
})

test('only a file attached by the user in this session authorizes an out-of-workspace read', async (t) => {
  const root = await workspace(t)
  const other = await workspace(t)
  const outside = path.join(other, 'other.mp4')
  await writeFile(outside, '')
  const ref = { name: 'other.mp4' }
  let reads = 0
  const attachments = {
    fileHostPath: () => outside,
    readFileStream: async function* () { reads += 1 },
  }
  const content = [{ type: 'file', attachment: ref }]

  for (const history of [[], [{ role: 'user', source: { kind: 'tool' }, content }]]) {
    await assert.rejects(probeSessionVideo({ videoPath: outside }, {
      workspaceRoot: root,
      session: { deriveMessages: () => history },
      attachments,
    }), /工作区/)
  }
  assert.equal(reads, 0)
  assert.deepEqual(await readdir(root), [])
})

const ffmpegAvailable = ['ffmpeg', 'ffprobe'].every((command) =>
  spawnSync(command, ['-version'], { windowsHide: true }).status === 0,
)

test('detects opening silence, black intervals and loudness and extracts timestamped PNGs', {
  skip: ffmpegAvailable ? false : 'FFmpeg and ffprobe are required for the media integration test',
}, async (t) => {
  const root = await workspace(t)
  const clip = path.join(root, '开头测试 video.mp4')
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=144x256:r=25:d=1',
    '-f', 'lavfi', '-i', 'color=purple:s=144x256:r=25:d=7',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=3.2',
    '-f', 'lavfi', '-i', 'sine=frequency=480:r=48000:d=4.8',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a][3:a]concat=n=2:v=0:a=1[a]',
    '-map', '[v]', '-map', '[a]', '-c:v', 'mpeg4', '-c:a', 'aac', clip,
  ], { windowsHide: true })

  const result = await probeVideo({ videoPath: clip }, { workspaceRoot: root })
  assert.equal(result.metadata.fileName, '开头测试 video.mp4')
  assert.equal(result.metadata.durationSec, 8)
  assert.equal(result.metadata.fps, 25)
  assert.equal(result.metadata.aspectRatio, '9:16')
  assert.equal(result.metadata.isVertical9x16, true)
  assert.equal(result.metadata.hasAudio, true)
  assert.equal(result.metadata.audioCodec, 'aac')
  assert.equal(result.metadata.first3sSilent, true)
  assert.equal(result.metadata.first3sBlack, true)
  assert.deepEqual(result.metadata.openingSilenceSegments, [{ startSec: 0, endSec: 3 }])
  assert.deepEqual(result.metadata.openingBlackSegments, [{ startSec: 0, endSec: 1 }])
  assert.ok(Number.isFinite(result.metadata.integratedLufs))
  assert.deepEqual(result.frameTimestampsSec, [0, 1, 2, 3, 4, 5, 6])
  assert.equal(result.frames.length, 7)
  for (const frame of result.frames) {
    const folder = path.dirname(frame)
    assert.equal(path.dirname(folder), root)
    assert.match(path.basename(folder), /^\.dsh-douyin-frames-/)
    assert.equal((await readFile(frame)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  }

  const metadataOnly = await probeVideo({ videoPath: clip, extractFrames: false }, { workspaceRoot: root })
  assert.deepEqual(metadataOnly.metadata, result.metadata)
  assert.deepEqual(metadataOnly.frames, [])
  assert.deepEqual(metadataOnly.frameTimestampsSec, [])

  const store = await workspace(t)
  const uploaded = path.join(store, '会议样片.mp4')
  const bytes = await readFile(clip)
  const ref = { name: path.basename(uploaded), bytes: bytes.length }
  const history = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] }]
  const attached = await probeSessionVideo({ videoPath: uploaded, extractFrames: false }, {
    workspaceRoot: root,
    session: { deriveMessages: () => history },
    attachments: {
      fileHostPath: () => uploaded,
      readFileStream: async function* (reference) {
        assert.equal(reference, ref)
        yield bytes
      },
    },
  })
  assert.equal(attached.metadata.fileName, ref.name)
  assert.equal(attached.metadata.durationSec, result.metadata.durationSec)
  assert.ok((await readdir(root)).every(name => !name.startsWith('.dsh-douyin-upload-')))
})
