import { link, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApplicationBackend } from '../../src/main/app/service'
import type { SecretStore } from '../../src/main/security/secret-store'
import type { Session } from '../../src/shared/api'
import { PermissionService } from '../../src/main/permissions/permission-service'

const showItemInFolder = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ dialog: {}, shell: { showItemInFolder }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))
import { ApplicationService } from '../../src/main/app/service'

const scratch: string[] = []
afterEach(async () => { showItemInFolder.mockReset(); for (const root of scratch.splice(0)) await rm(root, { recursive: true, force: true }) })
async function setup() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kagent-explorer-')))
  scratch.push(root)
  const project = path.join(root, 'project')
  await mkdir(project)
  const userData = path.join(root, 'userData')
  await mkdir(userData)
  const permissions = new PermissionService({ userData })
  const session: Session = { id: 's1', title: '任务', workspace: project, projectId: 'p1', mode: 'workspace', createdAt: '', updatedAt: '' }
  const backend = {
    authorizeWorkspace: vi.fn((directory: string) => permissions.bindWorkspace(directory)),
    listSessions: vi.fn(async () => [session]),
    listProjects: vi.fn(async () => [{ id: 'p1', canonicalRoot: project, displayName: '项目', lastOpenedAt: null }]),
  }
  const service = new ApplicationService(backend as unknown as ApplicationBackend, {} as SecretStore, vi.fn())
  return { root, project, service, session }
}

describe('project file listing', () => {
  it('uses the active checkout for generated files and falls back to the project for legacy sessions', async () => {
    const { root, project, service, session } = await setup()
    const checkout = path.join(root, 'managed')
    await mkdir(checkout)
    await writeFile(path.join(project, 'hello.txt'), 'source')
    await writeFile(path.join(checkout, 'hello.txt'), 'generated')
    session.workspace = checkout
    await expect(service.readProjectFile({ sessionId: 's1', path: 'hello.txt' })).resolves.toEqual({ available: true, content: 'generated' })
    await service.revealProjectFile({ sessionId: 's1', path: 'hello.txt' })
    expect(showItemInFolder).toHaveBeenLastCalledWith(path.join(checkout, 'hello.txt'))
    session.workspace = ''
    await expect(service.readProjectFile({ sessionId: 's1', path: 'hello.txt' })).resolves.toEqual({ available: true, content: 'source' })
  })
  it('reveals only regular files from the persisted project and supports non-previewable files', async () => {
    const { root, project, service } = await setup()
    await writeFile(path.join(project, '图片.png'), Buffer.from([0, 1, 2]))
    await service.revealProjectFile({ sessionId: 's1', path: '图片.png' })
    expect(showItemInFolder).toHaveBeenCalledWith(path.join(project, '图片.png'))
    await writeFile(path.join(root, 'private.txt'), 'private')
    await link(path.join(root, 'private.txt'), path.join(project, 'hardlink.txt'))
    await mkdir(path.join(project, '.kagent-recovery'))
    await symlink(root, path.join(project, 'outside'), process.platform === 'win32' ? 'junction' : 'dir')
    for (const file of ['../private.txt', path.join(root, 'private.txt'), 'outside/private.txt', 'hardlink.txt', '.kagent-recovery', 'missing.txt', '.', '图片.png:stream'])
      await expect(service.revealProjectFile({ sessionId: 's1', path: file })).rejects.toThrow('无法在资源管理器中打开此文件')
    await expect(service.revealProjectFile({ sessionId: 'unknown', path: '图片.png' })).rejects.toThrow('任务不存在')
    expect(showItemInFolder).toHaveBeenCalledOnce()
  })
  it('previews bounded UTF-8 text, reports binary and oversized files and refuses unsafe reads', async () => {
    const { root, project, service } = await setup()
    await writeFile(path.join(project, '说明.md'), '# 项目\nhello')
    await writeFile(path.join(project, 'binary.dat'), Buffer.from([0, 1, 2]))
    await writeFile(path.join(project, 'large.txt'), Buffer.alloc(1024 * 1024 + 1, 65))
    await mkdir(path.join(project, '.kagent-recovery'))
    await writeFile(path.join(project, '.kagent-recovery', 'original.txt'), 'private')
    await writeFile(path.join(root, 'outside.txt'), 'private')
    await symlink(path.join(root, 'outside.txt'), path.join(project, 'outside-link.txt'), 'file').catch(async () => {
      // Directory junctions do not require Windows symlink privileges.
      await symlink(root, path.join(project, 'outside-link-dir'), 'junction')
    })
    await expect(service.readProjectFile({ sessionId: 's1', path: '说明.md' })).resolves.toEqual({ available: true, content: '# 项目\nhello' })
    await expect(service.readProjectFile({ sessionId: 's1', path: 'binary.dat' })).resolves.toEqual({ available: false, reason: 'binary' })
    await expect(service.readProjectFile({ sessionId: 's1', path: 'large.txt' })).resolves.toEqual({ available: false, reason: 'too-large' })
    for (const file of ['../outside.txt', path.join(root, 'outside.txt'), '.kagent-recovery/original.txt', 'outside-link.txt', 'outside-link-dir/outside.txt', 'missing.txt'])
      await expect(service.readProjectFile({ sessionId: 's1', path: file })).rejects.toThrow('无法打开此文件')
  })

  it('reads the persisted project, sorts directories first and lists only immediate children', async () => {
    const { project, service } = await setup()
    await mkdir(path.join(project, 'src'))
    await writeFile(path.join(project, 'src', 'main.ts'), 'hello')
    await writeFile(path.join(project, 'file10.txt'), '')
    await writeFile(path.join(project, 'file2.txt'), '')
    for (const name of ['.git', 'node_modules', '.kagent-recovery']) await mkdir(path.join(project, name))
    await expect(service.listProjectFiles({ sessionId: 's1', directory: '' })).resolves.toEqual({
      entries: [{ path: 'src', type: 'directory' }, { path: 'file2.txt', type: 'file' }, { path: 'file10.txt', type: 'file' }], truncated: false,
    })
    await expect(service.listProjectFiles({ sessionId: 's1', directory: 'src' })).resolves.toEqual({ entries: [{ path: 'src/main.ts', type: 'file' }], truncated: false })
  })

  it('rejects traversal, absolute paths, recovery directories and directory links', async () => {
    const { root, project, service } = await setup()
    await mkdir(path.join(project, '.kagent-recovery'))
    await symlink(root, path.join(project, 'outside'), process.platform === 'win32' ? 'junction' : 'dir')
    const listing = await service.listProjectFiles({ sessionId: 's1', directory: '' })
    expect(listing.entries).toEqual([])
    for (const directory of ['..', '../project', 'C:\\private', root, '.kagent-recovery', 'outside', 'file:stream', 'missing']) {
      await expect(service.listProjectFiles({ sessionId: 's1', directory })).rejects.toThrow('无法读取此文件夹')
    }
  })

  it('supports legacy workspaces, refuses unbound or unknown sessions and bounds large directories', async () => {
    const { project, service, session } = await setup()
    session.projectId = undefined
    session.workspace = project
    await Promise.all(Array.from({ length: 202 }, (_, index) => writeFile(path.join(project, `file${index}.txt`), '')))
    const listing = await service.listProjectFiles({ sessionId: 's1', directory: '' })
    expect(listing.entries).toHaveLength(200)
    expect(listing.truncated).toBe(true)
    session.workspace = ''
    await expect(service.listProjectFiles({ sessionId: 's1', directory: '' })).rejects.toThrow('尚未绑定项目')
    await expect(service.listProjectFiles({ sessionId: 'missing', directory: '' })).rejects.toThrow('任务不存在')
  })
})
