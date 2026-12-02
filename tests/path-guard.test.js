import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { resolveReportPath, resolveVideoPath } from '../lib/path-guard.js'

async function fixtures(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dsh-path-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const base = await realpath(temp)
  const workspace = path.join(base, 'workspace')
  const outside = path.join(base, 'workspace-extra')
  await mkdir(workspace)
  await mkdir(outside)
  await writeFile(path.join(workspace, 'my clip.MOV'), '')
  await writeFile(path.join(outside, 'external.mp4'), '')
  return { workspace, outside }
}

test('resolves absolute and relative video paths inside the workspace', async (t) => {
  const { workspace } = await fixtures(t)
  const localClip = path.join(workspace, 'my clip.MOV')
  assert.equal(await resolveVideoPath('my clip.MOV', workspace), localClip)
  assert.equal(await resolveVideoPath(localClip, workspace), localClip)
  assert.equal(await resolveReportPath('audit.md', workspace), path.join(workspace, 'audit.md'))
  await mkdir(path.join(workspace, 'directory.mp4'))
  await assert.rejects(resolveVideoPath('directory.mp4', workspace), /普通/)
  await assert.rejects(resolveVideoPath('program.txt', workspace), /扩展名/)
})

test('rejects traversal and sibling paths sharing the workspace prefix', async (t) => {
  const { workspace, outside } = await fixtures(t)
  await assert.rejects(resolveVideoPath('../workspace-extra/external.mp4', workspace), /工作区/)
  await assert.rejects(resolveVideoPath(path.join(outside, 'external.mp4'), workspace), /工作区/)
  await assert.rejects(resolveReportPath('../workspace-extra/audit.md', workspace), /工作区/)
  await assert.rejects(resolveReportPath('notes.json', workspace), /扩展名/)
})

test('rejects paths through a link or junction to a directory outside the workspace', async (t) => {
  const { workspace, outside } = await fixtures(t)
  await symlink(outside, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(resolveVideoPath('linked/external.mp4', workspace), /工作区/)
  await assert.rejects(resolveReportPath('linked/audit.md', workspace), /工作区/)
})

test('accepts a canonical absolute file path when the workspace uses a directory alias', async (t) => {
  const { workspace, outside } = await fixtures(t)
  const alias = path.join(outside, 'linked-workspace')
  await symlink(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(await resolveVideoPath(path.join(workspace, 'my clip.MOV'), alias), path.join(workspace, 'my clip.MOV'))
  assert.equal(await resolveReportPath(path.join(workspace, 'audit.md'), alias), path.join(workspace, 'audit.md'))
})
