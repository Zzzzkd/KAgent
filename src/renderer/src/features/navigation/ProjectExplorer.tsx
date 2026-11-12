import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { KAgentApi, ProjectDirectory, ProjectFileEntry, ProjectFilesInput } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { ProjectFilePreview } from './ProjectFilePreview'
import './project-explorer.css'

type DirectoryState = { phase: 'loading' | 'ready' | 'error'; listing?: ProjectDirectory }

export interface ProjectExplorerProps {
  sessionId: string | undefined
  projectName: string
  hasProject: boolean
  onList: ((input: ProjectFilesInput) => Promise<ProjectDirectory>) | undefined
  onRead?: KAgentApi['readProjectFile']
  onClose: () => void
  resizeHandle?: React.ReactNode
  openFile?: { path: string; revision: number } | null
  revealTreeRevision?: number
}

/** Directories are loaded on expansion; closing or switching projects discards pending results. */
export function ProjectExplorer({ sessionId, projectName, hasProject, onList, onRead, onClose, resizeHandle, openFile, revealTreeRevision }: ProjectExplorerProps): React.JSX.Element {
  const [directories, setDirectories] = useState<Record<string, DirectoryState>>({})
  const [expanded, setExpanded] = useState(() => new Set(['']))
  const [selected, setSelected] = useState('')
  const [filter, setFilter] = useState('')
  const [revision, setRevision] = useState(0)
  const [focusedPath, setFocusedPath] = useState('')
  const [treeOpen, setTreeOpen] = useState(true)
  const generation = useRef(0)
  const pending = useRef(new Set<string>())
  const treeRef = useRef<HTMLUListElement>(null)
  const treeToggleRef = useRef<HTMLButtonElement>(null)
  const previewRef = useRef<HTMLElement>(null)

  useEffect(() => { if (revealTreeRevision) setTreeOpen(true) }, [revealTreeRevision])

  const load = useCallback(async (directory: string): Promise<void> => {
    if (!sessionId || !onList || !hasProject || pending.current.has(directory)) return
    const version = generation.current
    pending.current.add(directory)
    setDirectories(current => ({ ...current, [directory]: { phase: 'loading' } }))
    try {
      const listing = await onList({ sessionId, directory })
      if (version === generation.current) setDirectories(current => ({ ...current, [directory]: { phase: 'ready', listing } }))
    } catch {
      if (version === generation.current) setDirectories(current => ({ ...current, [directory]: { phase: 'error' } }))
    } finally {
      if (version === generation.current) pending.current.delete(directory)
    }
  }, [sessionId, hasProject, onList])

  useEffect(() => {
    void load('')
    return () => { generation.current++; pending.current.clear() }
  }, [load])

  useEffect(() => {
    if (!openFile || !sessionId || !hasProject) return
    const parts = openFile.path.split('/')
    const ancestors = ['']
    for (let index = 1; index < parts.length; index++) ancestors.push(parts.slice(0, index).join('/'))
    setSelected(openFile.path)
    setFilter('')
    setFocusedPath('')
    setExpanded(current => new Set([...current, ...ancestors]))
    setRevision(value => value + 1)
    for (const directory of ancestors) void load(directory)
    previewRef.current?.focus()
  }, [openFile, sessionId, hasProject, load])

  const refresh = (): void => {
    generation.current++
    pending.current.clear()
    setDirectories({})
    setExpanded(new Set(['']))
    setFocusedPath('')
    setRevision(value => value + 1)
    void load('')
  }
  const toggle = (directory: string): void => {
    const opening = !expanded.has(directory)
    setExpanded(current => {
      const next = new Set(current)
      if (opening) next.add(directory)
      else next.delete(directory)
      return next
    })
    if (opening && directories[directory]?.phase !== 'ready') void load(directory)
  }
  const focusItem = (item: HTMLButtonElement | undefined): void => {
    if (!item) return
    setFocusedPath(item.dataset.path!)
    item.focus()
  }
  const onTreeKeyDown = (event: React.KeyboardEvent): void => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[role="treeitem"]')
    if (!target) return
    const items = Array.from(treeRef.current?.querySelectorAll<HTMLButtonElement>('[role="treeitem"]') ?? [])
    const index = items.indexOf(target)
    const path = target.dataset.path!
    const open = target.getAttribute('aria-expanded')
    if (event.key === 'ArrowDown') focusItem(items[Math.min(index + 1, items.length - 1)])
    else if (event.key === 'ArrowUp') focusItem(items[Math.max(0, index - 1)])
    else if (event.key === 'Home') focusItem(items[0])
    else if (event.key === 'End') focusItem(items.at(-1))
    else if (event.key === 'ArrowRight') {
      if (open === 'false') toggle(path)
      else if (open === 'true' && items[index + 1]?.dataset.parent === path) focusItem(items[index + 1])
    } else if (event.key === 'ArrowLeft') {
      if (open === 'true') toggle(path)
      else focusItem(items.find(item => item.dataset.path === target.dataset.parent))
    } else return
    event.preventDefault()
  }
  const needle = filter.trim().toLocaleLowerCase()
  const matches = (entry: ProjectFileEntry): boolean => !needle || entry.path.toLocaleLowerCase().includes(needle)
    || Boolean(entry.type === 'directory' && directories[entry.path]?.listing?.entries.some(matches))
  const children = (directory: string, depth: number): React.ReactNode => {
    const state = directories[directory]
    if (!state || state.phase === 'loading') return <li role="none" className="explorer-note" style={{ paddingLeft: `${16 + depth * 16}px` }}><span role="status">正在加载…</span></li>
    if (state.phase === 'error') return <li role="none" className="explorer-note explorer-error">
      <span role="alert">无法读取此文件夹</span><button type="button" onClick={() => void load(directory)}>重试</button>
    </li>
    const listing = state.listing!
    const entries = listing.entries.filter(matches)
    return <>
      {entries.length === 0 && <li role="none" className="explorer-note" style={{ paddingLeft: `${16 + depth * 16}px` }}>{needle ? '未找到匹配文件' : '空文件夹'}</li>}
      {entries.map(entry => {
        const folder = entry.type === 'directory'
        const open = expanded.has(entry.path) || Boolean(needle && directories[entry.path]?.listing)
        const name = entry.path.split('/').at(-1)!
        return <li key={entry.path} role="none">
          <button type="button" role="treeitem" className={`explorer-row${selected === entry.path ? ' selected' : ''}`}
            tabIndex={focusedPath === entry.path ? 0 : -1} aria-level={depth + 1} aria-expanded={folder ? open : undefined} aria-selected={selected === entry.path}
            data-path={entry.path} data-parent={directory} title={entry.path} style={{ paddingLeft: `${8 + depth * 16}px` }}
            onFocus={event => { focusItem(event.currentTarget) }}
            onClick={() => { if (folder) toggle(entry.path); else setSelected(entry.path) }}>
            <span className="explorer-chevron">{folder && <Icon name={open ? 'chevron' : 'chevron-right'} size={12} />}</span>
            <Icon name={folder ? open ? 'folder-open' : 'folder' : 'file'} size={16} />
            <span className="explorer-name">{name}</span>
          </button>
          {folder && open && <ul role="group">{children(entry.path, depth + 1)}</ul>}
        </li>
      })}
      {listing.truncated && <li role="none" className="explorer-note"><Icon name="alert" />目录项目较多，仅显示前 200 项。</li>}
    </>
  }
  return <aside id="project-explorer" className="project-explorer" aria-label="资源管理器" onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() }
  }}>
    {resizeHandle}
    <header className="explorer-header"><div className="explorer-tab"><Icon name="file" size={16} /><strong title={selected || '打开文件'}>{selected.split('/').at(-1) || '打开文件'}</strong>
      {selected && <button type="button" aria-label="关闭文件预览" title="关闭文件预览" onClick={() => {
        setSelected('')
        const items = Array.from(treeRef.current?.querySelectorAll<HTMLButtonElement>('[role="treeitem"]') ?? [])
        if (treeOpen) focusItem(items.find(item => item.dataset.path === selected) ?? items[0])
        else treeToggleRef.current?.focus()
      }}><Icon name="x" /></button>}</div><div className="explorer-actions">
      <button type="button" className="explorer-tree-toggle" ref={treeToggleRef}
        aria-label={treeOpen ? '收起文件树' : '展开文件树'} title={treeOpen ? '收起文件树' : '展开文件树'}
        aria-expanded={treeOpen} aria-controls="project-explorer-directory" disabled={!hasProject || !onList}
        onClick={() => setTreeOpen(value => !value)}><Icon name={treeOpen ? 'folder-open' : 'folder'} size={16} /></button>
      <button type="button" aria-label="刷新项目文件" title="刷新项目文件" disabled={!hasProject || !onList} onClick={refresh}><Icon name="refresh" size={16} /></button>
      <button type="button" aria-label="关闭侧面板" title="关闭侧面板" onClick={onClose}><Icon name="x" size={16} /></button>
    </div></header>
    {!hasProject ? <div className="explorer-empty"><Icon name="folder" size={28} /><strong>尚未绑定项目</strong></div>
      : !onList ? <div className="explorer-empty" role="status">文件服务暂不可用，请重启应用后重试。</div>
      : <>
        <div className="explorer-body">
        <section className="explorer-preview" aria-label="文件预览" tabIndex={-1} ref={previewRef}>
          <ProjectFilePreview key={selected} sessionId={sessionId} projectName={projectName} path={selected} revision={revision} onRead={onRead} treeOpen={treeOpen} />
        </section>
        <div id="project-explorer-directory" className="explorer-directory" hidden={!treeOpen}>
        <label className="explorer-filter"><Icon name="search" size={14} /><input type="search" aria-label="筛选文件" placeholder="筛选文件…" value={filter} onChange={event => { setFilter(event.target.value); setFocusedPath('') }} /></label>
        <ul className="explorer-tree" role="tree" aria-label="项目文件" ref={treeRef} onKeyDown={onTreeKeyDown}>
          <li role="none"><button type="button" role="treeitem" className="explorer-row explorer-root" tabIndex={focusedPath === '' ? 0 : -1} aria-level={1}
            aria-expanded={expanded.has('')} data-path="" title={projectName} onFocus={event => focusItem(event.currentTarget)} onClick={() => toggle('')}>
            <span className="explorer-chevron"><Icon name={expanded.has('') ? 'chevron' : 'chevron-right'} size={12} /></span>
            <Icon name="folder-open" size={16} /><span className="explorer-name">{projectName}</span>
          </button>{expanded.has('') && <ul role="group">{children('', 1)}</ul>}</li>
        </ul>
        {needle && <div className="explorer-filter-hint">仅筛选已加载的文件</div>}
        </div>
        </div>
        <div className="explorer-footer" title={selected}>{selected || '项目文件'}{selected && <span>只读</span>}</div>
      </>}
  </aside>
}
