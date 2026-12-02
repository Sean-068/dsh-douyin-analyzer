import { lstat, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

function assertWithin(root, target, canonical = false) {
  const relative = path.relative(root, target)
  // Windows also supports case-sensitive directories. Real paths preserve the stored casing.
  const canonicalPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`
  const caseMismatch = canonical && process.platform === 'win32' && target !== root && !target.startsWith(canonicalPrefix)
  if (caseMismatch || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('路径必须位于当前工作区内。')
  }
}

async function resolveRequestedPath(userPath, workspaceRoot, extensions) {
  if (typeof userPath !== 'string' || !userPath.trim() || userPath.includes('\0')) {
    throw new Error('请提供有效的本地文件路径。')
  }
  if (process.platform === 'win32' && (
    /^[\\/]{2}[.?][\\/]/.test(userPath) || userPath.slice(path.parse(userPath).root.length).includes(':')
  )) {
    throw new Error('路径必须指向普通本地文件。')
  }

  const configuredRoot = path.resolve(workspaceRoot)
  const root = await realpath(configuredRoot)
  if (!(await stat(root)).isDirectory()) throw new Error('工作区路径必须指向目录。')

  const requestedPath = path.resolve(configuredRoot, userPath)
  // Accept absolute paths to the canonical workspace as well as to its configured alias.
  try {
    assertWithin(configuredRoot, requestedPath)
  } catch {
    assertWithin(root, requestedPath)
  }
  if (!extensions.includes(path.extname(requestedPath).toLowerCase())) {
    throw new Error(`文件扩展名须为 ${extensions.join(' 或 ')}。`)
  }
  return { root, requestedPath }
}

export async function resolveVideoPath(videoPath, workspaceRoot = process.cwd()) {
  const extensions = ['.mp4', '.mov']
  const { root, requestedPath } = await resolveRequestedPath(videoPath, workspaceRoot, extensions)
  const target = await realpath(requestedPath)
  assertWithin(root, target, true)
  const info = await stat(target)
  if (!info.isFile() || !extensions.includes(path.extname(target).toLowerCase())) {
    throw new Error('视频路径必须指向普通的 .mp4 或 .mov 文件。')
  }
  return target
}

export async function resolveReportPath(savePath, workspaceRoot = process.cwd()) {
  const { root, requestedPath } = await resolveRequestedPath(savePath, workspaceRoot, ['.md', '.markdown'])
  const parent = await realpath(path.dirname(requestedPath))
  assertWithin(root, parent, true)
  const target = path.join(parent, path.basename(requestedPath))

  const existing = await lstat(target).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (existing && !existing.isFile()) {
    throw new Error('报告路径必须指向普通文件。')
  }
  return target
}
