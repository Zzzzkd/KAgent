import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Regression guard for the settings page: it replaces the workspace instead of
// floating above it, so it owns the whole window and scrolls in one column.
// Read the stylesheets in the same order main.tsx imports them.
const sheets = ['tokens.css', 'style.css', 'extra.css', 'settings.css'].map(name =>
  readFileSync(fileURLToPath(new URL(`../../src/renderer/src/${name}`, import.meta.url)), 'utf8'),
);
const css = sheets.join('\n');
const modelSection = readFileSync(fileURLToPath(new URL('../../src/renderer/src/features/settings/ModelSettingsSection.tsx', import.meta.url)), 'utf8');
const page = readFileSync(fileURLToPath(new URL('../../src/renderer/src/features/settings/SettingsPage.tsx', import.meta.url)), 'utf8');
const composer = readFileSync(fileURLToPath(new URL('../../src/renderer/src/features/conversation/Composer.tsx', import.meta.url)), 'utf8');
const messageColumn = readFileSync(fileURLToPath(new URL('../../src/renderer/src/features/conversation/MessageColumn.tsx', import.meta.url)), 'utf8');
const appShell = readFileSync(fileURLToPath(new URL('../../src/renderer/src/app/AppShell.tsx', import.meta.url)), 'utf8');

function blocks(selector: string): string[] {
  const pattern = new RegExp(`(?:^|\\n)\\s*${selector.replaceAll('.', '\\.')}\\s*\\{([^}]*)\\}`, 'gm');
  return [...css.matchAll(pattern)].map(match => match[1]);
}

describe('settings page frame', () => {
  it('covers the workspace and keeps the scroll in the content column', () => {
    const overlay = blocks('.settings-overlay').join('');
    expect(overlay).toMatch(/position:\s*fixed/);
    // The top strip is not ours: the layer starts below the title bar.
    expect(overlay).toMatch(/inset:\s*var\(--topbar-height\) 0 0/);
    expect(overlay).toMatch(/z-index:\s*(\d+)/);
    // The overlay must paint above the composer card and its model popover.
    const zIndex = Number(overlay.match(/z-index:\s*(\d+)/)![1]);
    expect(zIndex).toBeGreaterThan(0);
    const root = blocks('.settings-page').join('');
    expect(root).toMatch(/height:\s*100%/);
    expect(root).toMatch(/display:\s*flex/);
    expect(root).toMatch(/overflow:\s*hidden/);
    const content = blocks('.settings-content').join('');
    expect(content).toMatch(/overflow-y:\s*auto/);
    // The page itself must not scroll: only the content column does.
    expect(content).toMatch(/flex:\s*1 1 auto/);
  });

  it('keeps the provider list beside the provider detail', () => {
    const card = blocks('.provider-card').join('');
    expect(card).toMatch(/display:\s*grid/);
    // The detail column must shrink below its intrinsic content width. Sidebar
    // pixel tuning is independent of the two-column layout contract.
    expect(card).toMatch(/grid-template-columns:\s*\d+px minmax\(0,\s*1fr\)/);
    // The list column and the detail column are two separate grid areas.
    expect(blocks('.provider-column').join('')).toMatch(/border-right:\s*1px solid/);
    expect(blocks('.provider-detail').join('')).toMatch(/min-width:\s*0/);
  });

  it('marks the selected model with the neutral selection surface', () => {
    expect(blocks('.provider-item.selected').join('')).toMatch(/background:\s*var\(--bg-selected-soft\)/);
    expect(blocks(':focus').join('')).toMatch(/outline:\s*none/);
    expect(blocks('.provider-item:focus-visible')).toEqual([]);
    expect(blocks('.provider-field input:focus')).toEqual([]);
  });

  it('uses the same rounded light hover surface in settings navigation', () => {
    const navItem = blocks('.settings-nav-item').join('');
    expect(navItem).toMatch(/border-radius:\s*var\(--radius-md\)/);
    expect(css).toMatch(/\.settings-nav-item:hover:not\(\.active\)\s*\{[^}]*background:\s*var\(--bg-hover-soft\)/);
  });

  it('uses semantic tokens only: no raw colours in the settings stylesheet', () => {
    const settingsCss = readFileSync(fileURLToPath(new URL('../../src/renderer/src/settings.css', import.meta.url)), 'utf8');
    const rawColours = settingsCss.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g) ?? [];
    expect(rawColours).toEqual([]);
  });
});

describe('settings markup wiring', () => {
  it('renders the page shell with a navigation column and a back button', () => {
    expect(page).toContain('className="settings-page"');
    expect(page).toContain('aria-label="设置导航"');
    expect(page).toContain('返回工作区');
    // The settings page is a view, not a dialog: no modal semantics.
    expect(page).not.toContain('role="dialog"');
    expect(page).not.toContain('aria-modal');
  });

  it('keeps the saved-model navigation beside the editable form', () => {
    expect(modelSection).toContain('className="provider-card"');
    expect(modelSection).toContain('aria-label="已添加的模型"');
    expect(modelSection).toContain('className="provider-detail"');
    // The save button submits the provider form from inside the page.
    expect(modelSection).toContain('id="model-profile-form"');
    expect(modelSection).toContain('type="submit"');
  });
});

// The reviewed layout has no divider under the title bar and no fine print
// under the composer. Neither may come back as "helpful" chrome.
describe('quiet window chrome', () => {
  it('draws no line under the title bar', () => {
    const header = blocks('.topbar').join('');
    expect(header).not.toMatch(/border-bottom/);
    // Backgrounds belong to the content below the clear window title bar.
    expect(header).toMatch(/background:\s*transparent/);
    expect(header).toMatch(/position:\s*sticky/);
  });

  it('keeps the composer free of disclaimer fine print', () => {
    expect(composer).not.toContain('composer-disclaimer');
    expect(composer).not.toContain('内容由 AI 生成');
    expect(css).not.toMatch(/\.composer-disclaimer/);
  });
});

// The top strip is drawn once by the workspace and stays on both pages. The
// left column below it is the continuation of the workspace sidebar, so its
// width and vertical alignment must match exactly or a step appears where the
// settings page takes over (reported as "侧栏突出来了").
describe('sidebar continuity across views', () => {
  it('gives the settings nav column the workspace sidebar width', () => {
    const nav = blocks('.settings-nav').join('');
    const sidebar = blocks('.sidebar').join('');
    expect(sidebar).toMatch(/width:\s*var\(--sidebar-width\)/);
    expect(nav).toMatch(/width:\s*var\(--sidebar-width\)/);
    // A hardcoded wider value is what made the column stick out 16px. The
    // responsive widths live in the token layer too, not in a component rule.
    expect(nav).not.toMatch(/width:\s*\d+px/);
    expect(sidebar).not.toMatch(/width:\s*\d+px/);
    expect(css.match(/--sidebar-width:\s*\d+px/g)?.length).toBe(3);
    // Both columns draw the same divider, so the line stays continuous.
    expect(sidebar).toMatch(/border-right:\s*1px solid/);
    expect(nav).toMatch(/border-right:\s*1px solid/);
  });

  it('centres the rail on the same line as the window controls', () => {
    expect(css).toMatch(/--rail-height:\s*var\(--topbar-height\)/);
    const rail = blocks('.rail').join('');
    expect(rail).toMatch(/height:\s*var\(--rail-height\)/);
    // Navigation backgrounds start below the rail, which stays at window y=0.
    expect(blocks('.sidebar').join('')).toMatch(/margin-top:\s*var\(--topbar-height\)/);
    expect(rail).toMatch(/position:\s*absolute/);
    expect(rail).toMatch(/top:\s*0/);
  });
});

// The window controls are drawn over the top strip. That strip is always the
// workspace header: it stays untouched on every page, and no page content
// (headings, action buttons, or even the back command) may sit inside it.
describe('window title bar safe area', () => {
  it('starts the settings layer below the one unchanged title bar', () => {
    const overlay = blocks('.settings-overlay').join('');
    expect(overlay).toMatch(/inset:\s*var\(--topbar-height\) 0 0/);
    // The page draws no strip of its own and does not scroll.
    const root = blocks('.settings-page').join('');
    expect(root).toMatch(/height:\s*100%/);
    expect(root).toMatch(/overflow:\s*hidden/);
    expect(css).not.toMatch(/\.settings-titlebar/);
    expect(blocks('.settings-content').join('')).toMatch(/overflow-y:\s*auto/);
    // An invisible strip reaches back over the unchanged header so the
    // window can still be dragged while the workspace is inert.
    const drag = blocks('.titlebar-drag-strip').join('');
    expect(drag).toMatch(/-webkit-app-region:\s*drag/);
    expect(drag).toMatch(/height:\s*var\(--topbar-height\)/);
    expect(drag).toMatch(/top:\s*calc\(-1 \* var\(--topbar-height\)\)/);
  });

  it('pins the workspace header when the main column scrolls', () => {
    const header = blocks('.topbar').join('');
    expect(header).toMatch(/height:\s*var\(--topbar-height\)/);
    expect(header).toMatch(/position:\s*sticky/);
    expect(header).toMatch(/top:\s*0/);
    // The header stays separate from the scrolling workspace below it.
    expect(header).toMatch(/background:\s*transparent/);
    // Both halves of the strip keep dragging the window.
    expect(header).toMatch(/-webkit-app-region:\s*drag/);
    expect(blocks('.rail').join('')).toMatch(/-webkit-app-region:\s*drag/);
  });

  it('keeps page commands below the title bar', () => {
    // No settings strip, and the back command is the first item of the
    // navigation column, which starts under the strip.
    expect(page).not.toContain('settings-titlebar');
    const nav = page.indexOf('className="settings-nav"');
    const back = page.indexOf('返回工作区');
    expect(nav).toBeGreaterThan(-1);
    expect(back).toBeGreaterThan(nav);
    // Headings and form actions belong to the content column too.
    expect(modelSection).toContain('className="settings-head-actions"');
  });
});

// The prompt rail is a quick-jump index in the gutter left of the messages,
// modelled on dsh-prompt-rail. It must never cover the window controls or
// swallow clicks on the conversation text.
describe('prompt quick-jump rail', () => {
  it('sits in the gutter below the title bar without scrolling with the messages', () => {
    const rail = blocks('.prompt-rail').join('');
    expect(rail).toMatch(/position:\s*absolute/);
    expect(rail).toMatch(/left:\s*var\(--sidebar-width\)/);
    expect(rail).toMatch(/top:\s*var\(--topbar-height\)/);
    expect(rail).toMatch(/align-items:\s*center/);
    // Only the marks themselves are clickable.
    expect(rail).toMatch(/pointer-events:\s*none/);
    expect(blocks('.prompt-rail-marks').join('')).toMatch(/pointer-events:\s*auto/);
    // The collapsed sidebar shifts the gutter by the same amount.
    expect(css).toMatch(/\.app-shell:has\(\.sidebar\.collapsed\) \.prompt-rail\s*\{[^}]*--sidebar-collapsed-width/);
  });

  it('floats the preview over the message column without blocking it', () => {
    const card = blocks('.prompt-rail-preview').join('');
    expect(card).toMatch(/position:\s*absolute/);
    expect(card).toMatch(/pointer-events:\s*none/);
    expect(card).toMatch(/background:\s*var\(--bg-raised\)/);
    expect(card).toMatch(/--prompt-rail-preview-shift/);
    expect(blocks('.prompt-rail-preview p').join('')).toMatch(/-webkit-line-clamp/);
    // High contrast needs a visible border and system-coloured marks.
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*?\.prompt-rail-preview \{ border: 1px solid CanvasText/);
  });

  it('drives mark widths from tokens and keeps the gutter clear when narrow', () => {
    const line = blocks('.prompt-rail-mark::after').join('');
    expect(line).toMatch(/width:\s*var\(--prompt-rail-mark-idle\)/);
    expect(line).toMatch(/background:\s*var\(--border\)/);
    expect(css).toMatch(/--prompt-rail-mark-0:\s*28px/);
    expect(css).toMatch(/\.app-shell:has\(\.prompt-rail\) \.message-column \{ padding-left: var\(--prompt-rail-gutter\)/);
  });

  it('mounts the rail beside the panel and tags user messages as jump targets', () => {
    expect(appShell).toContain('<PromptRail');
    expect(appShell).toContain('onJump={props.onJumpToPrompt}');
    expect(messageColumn).toContain('data-prompt-id={user ? message.id : undefined}');
  });
});

// Folding removes the whole sidebar. The only way back must live in the
// unchanged title bar and be reachable from the keyboard too.
describe('complete sidebar fold', () => {
  it('keeps the reopen button in the header and documents Ctrl+B', () => {
    expect(css).toMatch(/--sidebar-collapsed-width:\s*0px/);
    expect(blocks('.sidebar.collapsed').join('')).toMatch(/display:\s*none/);
    expect(appShell).toContain('className="sidebar-reopen"');
    expect(appShell).toContain('aria-label="展开侧栏"');
    expect(appShell).toContain("event.key.toLowerCase() !== 'b'");
    const shortcuts = readFileSync(fileURLToPath(new URL('../../src/renderer/src/features/settings/ShortcutsSection.tsx', import.meta.url)), 'utf8');
    expect(shortcuts).toContain('折叠 / 展开侧栏');
  });
});

// The top-right corner belongs to the system window controls. The workspace /
// approval status chip was removed from there; the composer still owns it.
describe('quiet title bar corner', () => {
  it('renders no status chip in the header', () => {
    expect(appShell).not.toContain('className="header-actions"');
    expect(appShell).not.toContain('className="privacy');
    expect(appShell).not.toContain('未绑定工作区 · 无文件工具');
    expect(appShell).not.toContain('工作区文件 ·');
    expect(blocks('.privacy')).toEqual([]);
    expect(blocks('.header-actions')).toEqual([]);
  });

  it('keeps the window-control safe area and the composer status affordances', () => {
    // Only the padding for the platform-drawn buttons remains on the right.
    const topbar = blocks('.topbar').join('');
    expect(topbar).toMatch(/padding:\s*0 var\(--space-4\)/);
    expect(css).toMatch(/\.topbar \{\s*-webkit-app-region:\s*drag;\s*padding-right:\s*calc\(/);
    expect(css).toMatch(/\.topbar-title-text \{ overflow: hidden/);
    // Binding state and the approval mode remain in the composer toolbar.
    expect(composer).toContain("'未绑定工作区'");
    expect(composer).toContain('<ApprovalModeMenu');
    expect(composer).not.toContain('approval-warning');
  });
});
