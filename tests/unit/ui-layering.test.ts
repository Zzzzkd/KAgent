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

function blocks(selector: string): string[] {
  const pattern = new RegExp(`(?:^|\\n)\\s*${selector.replaceAll('.', '\\.')}\\s*\\{([^}]*)\\}`, 'gm');
  return [...css.matchAll(pattern)].map(match => match[1]);
}

describe('settings page frame', () => {
  it('covers the workspace and keeps the scroll in the content column', () => {
    const overlay = blocks('.settings-overlay').join('');
    expect(overlay).toMatch(/position:\s*fixed/);
    expect(overlay).toMatch(/inset:\s*0/);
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
    expect(card).toMatch(/grid-template-columns:\s*264px 1fr/);
    // The list column and the detail column are two separate grid areas.
    expect(blocks('.provider-column').join('')).toMatch(/border-right:\s*1px solid/);
    expect(blocks('.provider-detail').join('')).toMatch(/min-width:\s*0/);
  });

  it('marks the selected provider and keeps the focus ring visible', () => {
    expect(blocks('.provider-item.selected').join('')).toMatch(/background:\s*var\(--bg-selected\)/);
    expect(blocks('.provider-item:focus-visible').join('')).toMatch(/outline:\s*2px solid/);
    expect(blocks('.provider-field input:focus').join('')).toMatch(/outline|box-shadow/);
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

  it('keeps the model section in the reference layout', () => {
    expect(modelSection).toContain('className="provider-card"');
    expect(modelSection).toContain('aria-label="供应商列表"');
    expect(modelSection).toContain('模型列表');
    expect(modelSection).toContain('API 格式');
    // The save button submits the provider form from inside the page.
    expect(modelSection).toContain('id="model-profile-form"');
    expect(modelSection).toContain('type="submit"');
  });
});
