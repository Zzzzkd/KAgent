import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Regression guard: a fixed backdrop with z-index:auto paints below
// .composer-wrap (z-index 5), so the message card covers the settings dialog.
// Read the stylesheets in the same order main.tsx imports them.
const sheets = ['tokens.css', 'style.css', 'extra.css'].map(name =>
  readFileSync(fileURLToPath(new URL(`../../src/renderer/src/${name}`, import.meta.url)), 'utf8'),
);
const css = sheets.join('\n');
const mainTsx = readFileSync(fileURLToPath(new URL('../../src/renderer/src/features/settings/ModelSettings.tsx', import.meta.url)), 'utf8');

function blocks(selector: string): string[] {
  const pattern = new RegExp(`(?:^|\\n)\\s*${selector.replaceAll('.', '\\.')}\\s*\\{([^}]*)\\}`, 'gm');
  return [...css.matchAll(pattern)].map(match => match[1]);
}

/** The winning z-index across every declaration of a rule (0 when unset). */
function zIndexOf(selector: string): number {
  const all = blocks(selector);
  expect(all.length, `missing CSS rule: ${selector}`).toBeGreaterThan(0);
  const values = all.flatMap(block => [...block.matchAll(/(?:^|;)\s*z-index:\s*(-?\d+)\s*;?/g)].map(m => Number(m[1])));
  return values.length ? values[values.length - 1] : 0;
}

describe('modal layering', () => {
  it('paints the settings dialog above the composer and its model popover', () => {
    const backdrop = zIndexOf('.modal-backdrop');
    expect(backdrop).toBeGreaterThan(zIndexOf('.composer-wrap'));
    // .model-menu has a large z-index, but it is nested inside .composer-wrap's
    // stacking context; keep a wide margin so neither can ever win.
    expect(backdrop).toBeGreaterThan(zIndexOf('.model-menu'));
    expect(backdrop).toBeGreaterThan(0);
  });

  it('covers the whole viewport', () => {
    const [block] = blocks('.modal-backdrop');
    expect(block).toMatch(/position:\s*fixed/);
    expect(block).toMatch(/inset:\s*0/);
  });
});

describe('settings dialog frame', () => {
  it('scrolls only the body so the close button keeps the rounded top-right', () => {
    const modal = blocks('.modal').join('');
    expect(modal).toMatch(/display:\s*flex/);
    expect(modal).toMatch(/overflow:\s*hidden/);
    const body = blocks('.modal-body').join('');
    expect(body).toMatch(/overflow-y:\s*auto/);
    expect(body).toMatch(/min-height:\s*0/);
    // the old sticky workaround would put the scrollbar back over the frame
    expect(blocks('.models-modal .modal-actions').join('')).not.toMatch(/position:\s*sticky/);
  });

  it('keeps the markup in sync with the fixed header / scrolling body / fixed footer', () => {
    expect(mainTsx).toContain('className="modal-body"');
    // the save button now sits outside the form, so it must stay associated
    expect(mainTsx).toContain('id="model-profile-form"');
    expect(mainTsx).toContain('form="model-profile-form"');
  });
});
