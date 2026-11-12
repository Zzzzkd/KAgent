// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReasoningEffortMenu, EFFORT_STEPS } from '../../src/renderer/src/features/conversation/ReasoningEffortMenu';
import type { ModelProfile, ReasoningEffort } from '../../src/shared/api';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Root[] = [];
function mount(element: React.JSX.Element): { host: HTMLDivElement; root: Root } {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  mounted.push(root);
  act(() => { root.render(element); });
  return { host, root };
}
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
});

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/renderer/src');
const read = (path: string): string => readFileSync(resolve(sourceRoot, path), 'utf8');
const style = read('style.css');
const composer = read('features/conversation/Composer.tsx');
const settingsSection = read('features/settings/ModelSettingsSection.tsx');
const appShell = read('app/AppShell.tsx');
const main = read('main.tsx');

const profiles: ModelProfile[] = [
  { id: 'p1', name: '默认模型', baseURL: 'https://mock.example/v1', model: '6 Astra', hasApiKey: true, keyStatus: 'available', reasoningEffort: 'high', effortFormat: 'flat' },
  { id: 'p2', name: '备用', baseURL: 'https://spare.example/v1', model: '6 Terra', hasApiKey: false, keyStatus: 'missing', reasoningEffort: 'auto', effortFormat: 'nested' },
];

function picker(overrides: Partial<React.ComponentProps<typeof ReasoningEffortMenu>> = {}) {
  const onChange = vi.fn(async (_effort: ReasoningEffort) => {});
  const onChooseModel = vi.fn(async (_profileId: string) => {});
  const onOpenSettings = vi.fn();
  const props = {
    effort: 'high' as ReasoningEffort, sessionKey: 'session-1',
    modelLabel: '6 Astra', modelTitle: '默认模型 · 6 Astra',
    profiles, activeProfileId: 'p1',
    disabled: false, effortDisabled: false, modelDisabled: false,
    onChange, onChooseModel, onOpenSettings, ...overrides,
  };
  return { props, ...mount(<ReasoningEffortMenu {...props} />) };
}
const trigger = (host: HTMLElement): HTMLButtonElement => host.querySelector<HTMLButtonElement>('.effort-trigger')!;
const card = (host: HTMLElement): HTMLElement | null => host.querySelector<HTMLElement>('.effort-card');
const menu = (host: HTMLElement): HTMLElement | null => host.querySelector<HTMLElement>('.model-menu');
const wrap = (host: HTMLElement): HTMLElement => host.querySelector<HTMLElement>('.effort-slider-wrap')!;
const openMenu = (host: HTMLElement): void => {
  act(() => { trigger(host).click(); });
  act(() => { host.querySelector<HTMLButtonElement>('.effort-card-model')!.click(); });
};

describe('model + effort pill', () => {
  it('shows model and level on one pill and opens the slider card', () => {
    const { host } = picker();
    expect(trigger(host).textContent).toContain('6 Astra');
    expect(trigger(host).textContent).toContain('高');
    expect(card(host)).toBeNull();
    act(() => { trigger(host).click(); });
    expect(card(host)).not.toBeNull();
    expect(card(host)!.querySelector('.effort-card-level')!.textContent).toBe('高');
    expect(host.querySelectorAll('.effort-dot')).toHaveLength(EFFORT_STEPS.length);
    expect(host.querySelectorAll('.effort-dot.filled')).toHaveLength(4);
    expect(host.querySelector<HTMLInputElement>('.effort-slider')!.value).toBe('3');
    expect(host.querySelector('.effort-clear')).toBeNull();
  });

  it('shows "auto" quietly with an empty track', () => {
    const { host } = picker({ effort: 'auto' });
    expect(trigger(host).textContent).toContain('自动');
    act(() => { trigger(host).click(); });
    expect(card(host)!.querySelector('.effort-card-level')!.textContent).toBe('自动');
    expect(host.querySelector<HTMLInputElement>('.effort-slider')!.value).toBe('0');
    expect(host.querySelectorAll('.effort-dot.filled')).toHaveLength(0);
    expect(host.querySelector('.effort-clear')).toBeNull();
  });

  it('reflects the selected level on the track and maps slider input to a level', () => {
    const { host, props } = picker({ effort: 'xhigh' });
    expect(trigger(host).textContent).toContain('极高');
    act(() => { trigger(host).click(); });
    const slider = host.querySelector<HTMLInputElement>('.effort-slider')!;
    expect(slider.value).toBe('4');
    expect(slider.getAttribute('aria-valuetext')).toBe('极高');
    expect(wrap(host).style.getPropertyValue('--effort-fill')).toBe('calc(17px + (100% - 34px) * 1)');
    expect(host.querySelectorAll('.effort-dot.filled')).toHaveLength(5);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(slider, '1');
      slider.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    expect(props.onChange).toHaveBeenCalledWith('low');
  });

  it('shows the energy effect only at maximum effort', () => {
    const { host, root, props } = picker({ effort: 'high' });
    act(() => { trigger(host).click(); });
    expect(wrap(host).classList.contains('is-max')).toBe(false);
    expect(host.querySelector('.effort-particles')).toBeNull();
    act(() => { root.render(<ReasoningEffortMenu {...props} effort="xhigh" />); });
    expect(wrap(host).classList.contains('is-max')).toBe(true);
    expect(host.querySelectorAll('.effort-particle')).toHaveLength(9);
    expect(host.querySelector('.effort-particles')?.getAttribute('aria-hidden')).toBe('true');
    act(() => { root.render(<ReasoningEffortMenu {...props} effort="medium" />); });
    expect(wrap(host).classList.contains('is-max')).toBe(false);
    expect(host.querySelector('.effort-particles')).toBeNull();
  });

  it('closes on Escape, restores focus, and hops to the model list', () => {
    const { host } = picker();
    act(() => { trigger(host).click(); });
    act(() => {
      card(host)!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(card(host)).toBeNull();
    expect(document.activeElement).toBe(trigger(host));
    openMenu(host);
    expect(card(host)).toBeNull();
    expect(menu(host)).not.toBeNull();
    expect(menu(host)!.querySelector('.model-menu-title')!.textContent).toBe('选择模型');
    const options = menu(host)!.querySelectorAll<HTMLButtonElement>('[role="option"]');
    expect(options).toHaveLength(2);
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    expect(options[0].textContent).toContain('6 Astra');
    expect(document.activeElement).toBe(options[0]);
  });

  it('chooses a model from the list and returns focus to the pill', async () => {
    const { host, props } = picker();
    openMenu(host);
    const options = menu(host)!.querySelectorAll<HTMLButtonElement>('[role="option"]');
    expect(options[1].textContent).toContain('缺少密钥');
    await act(async () => { options[1].click(); });
    expect(props.onChooseModel).toHaveBeenCalledWith('p2');
    expect(menu(host)).toBeNull();
    expect(document.activeElement).toBe(trigger(host));
  });

  it('navigates the model list with arrow keys and closes on Escape', () => {
    const { host } = picker();
    openMenu(host);
    const options = menu(host)!.querySelectorAll<HTMLButtonElement>('[role="option"]');
    act(() => {
      menu(host)!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(options[1]);
    act(() => {
      menu(host)!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(menu(host)).toBeNull();
    expect(document.activeElement).toBe(trigger(host));
  });

  it('closes on outside pointer down', () => {
    const { host } = picker();
    act(() => { trigger(host).click(); });
    expect(card(host)).not.toBeNull();
    act(() => { document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true })); });
    expect(card(host)).toBeNull();
  });

  it('opens settings instead of the card when no profiles exist', () => {
    const { host, props } = picker({ profiles: [], modelLabel: '尚未配置模型' });
    act(() => { trigger(host).click(); });
    expect(props.onOpenSettings).toHaveBeenCalledOnce();
    expect(card(host)).toBeNull();
  });

  it('closes when the session changes and stays inert when disabled', () => {
    const { host, root, props } = picker();
    act(() => { trigger(host).click(); });
    expect(card(host)).not.toBeNull();
    act(() => { root.render(<ReasoningEffortMenu {...props} sessionKey="session-2" />); });
    expect(card(host)).toBeNull();
    const disabled = picker({ disabled: true });
    expect(trigger(disabled.host).disabled).toBe(true);
  });
});

describe('reasoning effort wiring', () => {
  it('adds both settings controls and submits them with the profile', () => {
    expect(settingsSection).toContain('id="provider-effort"');
    expect(settingsSection).toContain('id="provider-effort-format"');
    expect(settingsSection).toContain('REASONING_EFFORTS.map');
    expect(main).toContain('reasoningEffort: profileForm.reasoningEffort');
    expect(main).toContain('effortFormat: profileForm.effortFormat');
    expect(main).toContain("profile.reasoningEffort ?? 'auto'");
  });

  it('mounts the unified picker in the composer', () => {
    expect(composer).toContain('<ReasoningEffortMenu effort={props.effectiveEffort}');
    expect(composer).toContain('onChange={effort => props.onChangeEffort(effort)}');
    expect(composer).not.toContain('onClear');
    expect(main).not.toContain('effortOverridden');
    expect(composer).toContain('onChooseModel={props.onChangeSessionModel}');
    expect(composer).not.toContain('model-trigger');
    expect(appShell).toContain('effectiveEffort={props.effectiveEffort}');
    expect(main).toContain('api.setSessionEffort({ sessionId, effort })');
  });

  it('styles a floating slider card with a token-driven fill and track dots', () => {
    expect(style).toMatch(/\.effort-card\s*\{[^}]*position:\s*absolute/);
    expect(style).toMatch(/\.effort-card\s*\{[^}]*bottom:\s*calc\(100%/);
    expect(style).toMatch(/\.effort-card\s*\{[^}]*width:\s*256px/);
    expect(style).toMatch(/\.effort-trigger,\s*\.effort-card,\s*\.model-menu\s*\{[^}]*font-family:\s*var\(--composer-toolbar-font\);[^}]*font-size:\s*var\(--composer-toolbar-font-size\);[^}]*font-weight:\s*var\(--fw-regular\)/);
    expect(style).not.toContain('.effort-clear');
    expect(style).toMatch(/\.effort-slider-wrap::before\s*\{[\s\S]*?var\(--effort-fill/);
    expect(style).toMatch(/\.effort-slider::-webkit-slider-thumb\s*\{[^}]*border-radius:\s*50%/);
    expect(style).toMatch(/@media \(max-width: 900px\)[\s\S]*?\.effort-trigger-effort \{ display: none/);
    expect(style).toContain('.effort-trigger-effort');
    expect(style).toMatch(/\.effort-trigger\s*\{[\s\S]*?background:\s*transparent/);
    expect(style).toMatch(/\.effort-trigger-model\s*\{[^}]*font-weight:\s*var\(--fw-regular\)/);
    expect(style).toContain('.model-menu-title');
    expect(style).not.toContain('.model-trigger');
  });
});
