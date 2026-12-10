import { bindPhaseReorder } from './phaseReorder';
import { ButtonComponent, Modal, Notice, Setting, type App } from 'obsidian';
import {
  clampCycles,
  clampMinutes,
  normalizeIntervals,
  normalizeNamedPhases,
  normalizeMode,
} from '../core/countdown';
import { t } from '../core/i18n';
import type { CountdownMode, CountdownPreset, PluginSettings } from '../core/types';

export interface CountdownPlanModalOptions {
  settings: PluginSettings;
  save: (patch: Partial<PluginSettings>) => Promise<void>;
  onSaved?: () => void;
}

/**
 * 倒计时流程编辑器 / the countdown plan editor.
 *
 * 侧栏与设置页共用这一处：两处各写一份表单，迟早会漏掉某个模式或某个夹取规则。
 * 编辑的是**下一次**运行的方案；当前一轮在开始时已经冻结，不会被这里改动。
 *
 * One editor for both the panel and the settings tab: two hand-written forms would eventually
 * disagree about a mode or a clamp. It edits the **next** run; the current plan is frozen at start.
 */
export class CountdownPlanModal extends Modal {
  private mode: CountdownMode;
  private downMinutes: number;
  private focusMinutes: number;
  private breakMinutes: number;
  private repeat: boolean;
  private cycles: number;
  private intervals: Array<{ name: string; seconds: number }>;
  private baseNames: { down: string; focus: string; break: string };
  private saving = false;
  private presets: CountdownPreset[];
  private presetName = '';
  private selectedPreset = -1;

  constructor(app: App, private readonly options: CountdownPlanModalOptions) {
    super(app);
    const settings = options.settings;
    this.baseNames = { down: settings.countdownBaseNames?.down ?? '', focus: settings.countdownBaseNames?.focus ?? '', break: settings.countdownBaseNames?.break ?? '' };
    this.presets = (settings.countdownPresets ?? []).filter(preset => preset && typeof preset.name === 'string' && Array.isArray(preset.phases));
    this.mode = normalizeMode(settings.countdownMode);
    this.downMinutes = clampMinutes(settings.countdownMinutes, 25);
    this.focusMinutes = clampMinutes(settings.countdownFocusMinutes, 25);
    this.breakMinutes = clampMinutes(settings.countdownBreakMinutes, 5);
    // 秒级新配置优先，旧分钟字段继续兜底 / Prefer second-based values with legacy minute fallback.
    const seconds = settings.countdownBaseSeconds;
    if (seconds?.down > 0) this.downMinutes = seconds.down / 60;
    if (seconds?.focus > 0) this.focusMinutes = seconds.focus / 60;
    if (seconds?.break > 0) this.breakMinutes = seconds.break / 60;
    this.repeat = settings.countdownRepeat === true;
    this.cycles = clampCycles(settings.countdownCycles);
    const named = normalizeNamedPhases(settings.countdownPhases);
    this.intervals = named.length ? named : normalizeIntervals(settings.countdownIntervals).map(minutes => ({ name: '', seconds: minutes * 60 }));
  }

  override onOpen(): void {
    this.modalEl.addClass('rtt-plan-editor');
    this.titleEl.setText(t('countdownPlanEditorTitle'));
    this.render();
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  private render(): void {
    const root = this.contentEl;
    root.empty();
    this.renderPresets(root);

    new Setting(root)
      .setName(t('countdownModeSetting'))
      .setDesc(t('countdownModeSwitchNextRun'))
      .addDropdown(dropdown => dropdown
        .addOption('down', t('countdownModeDown'))
        .addOption('pomodoro', t('countdownModePomodoro'))
        .addOption('interval', t('countdownModeInterval'))
        .setValue(this.mode)
        .onChange(value => { this.mode = normalizeMode(value); this.render(); }));

    if (this.mode === 'down') {
      this.minutesField(root, t('countdownMinutes'), () => this.downMinutes, value => { this.downMinutes = value; }, 'down');
    } else if (this.mode === 'pomodoro') {
      this.minutesField(root, t('countdownFocusMinutes'), () => this.focusMinutes, value => { this.focusMinutes = value; }, 'focus');
      this.minutesField(root, t('countdownBreakMinutes'), () => this.breakMinutes, value => { this.breakMinutes = value; }, 'break');
      new Setting(root)
        .setName(t('countdownRepeat'))
        .setDesc(t('countdownRepeatDesc'))
        .addToggle(toggle => toggle
          .setValue(this.repeat)
          .onChange(value => { this.repeat = value; this.render(); }));
      if (this.repeat) {
        new Setting(root)
          .setName(t('countdownCycles'))
          .addText(text => {
            text.inputEl.type = 'number';
            text.inputEl.min = '1';
            text.setValue(String(this.cycles)).onChange(raw => {
              const parsed = Number.parseInt(raw, 10);
              if (Number.isFinite(parsed)) this.cycles = clampCycles(parsed);
            });
          });
      }
    } else {
      this.renderPhases(root);
    }

    const error = root.createDiv({ cls: 'rtt-edit-error', attr: { role: 'alert', 'aria-live': 'polite' } });
    const actions = root.createDiv({ cls: 'rtt-modal-actions' });
    new ButtonComponent(actions).setButtonText(t('editCancel')).onClick(() => { if (!this.saving) this.close(); });
    const save = new ButtonComponent(actions).setButtonText(t('editSave')).setCta();
    save.onClick(() => {
      if (this.saving) return;
      this.saving = true;
      save.setDisabled(true);
      error.empty();
      void this.options.save({
        countdownMode: this.mode,
        countdownBaseNames: { ...this.baseNames },
        countdownBaseSeconds: { down: Math.round(this.downMinutes * 60), focus: Math.round(this.focusMinutes * 60), break: Math.round(this.breakMinutes * 60) },
        countdownMinutes: clampMinutes(this.downMinutes, 25),
        countdownFocusMinutes: clampMinutes(this.focusMinutes, 25),
        countdownBreakMinutes: clampMinutes(this.breakMinutes, 5),
        countdownRepeat: this.repeat,
        countdownCycles: clampCycles(this.cycles),
        countdownPhases: normalizeNamedPhases(this.intervals),
        countdownIntervals: this.intervals.map(phase => phase.seconds / 60),
      }).then(() => {
        this.options.onSaved?.();
        this.close();
      }).catch((reason: unknown) => {
        const message = reason instanceof Error ? reason.message : String(reason);
        if (this.contentEl.isConnected) error.setText(message);
        else new Notice(message);
      }).finally(() => {
        this.saving = false;
        save.setDisabled(false);
      });
    });
  }

  /** 预设仅应用到草稿；保存方案后用于下一轮 / Presets apply to the draft for the next run. */
  private renderPresets(root: HTMLElement): void {
    new Setting(root).setName('周期预设').setDesc('载入后可继续编辑；当前倒计时不变。')
      .addDropdown(dropdown => {
        dropdown.addOption('-1', '选择预设');
        this.presets.forEach((preset, index) => dropdown.addOption(String(index), preset.name));
        dropdown.setValue(String(this.selectedPreset)).onChange(raw => {
          const index = Number(raw), preset = this.presets[index];
          if (!preset) return;
          this.selectedPreset = index; this.presetName = preset.name;
          this.mode = normalizeMode(preset.mode);
          this.baseNames = { down: preset.baseNames?.down ?? '', focus: preset.baseNames?.focus ?? '', break: preset.baseNames?.break ?? '' };
          this.downMinutes = Math.max(1 / 60, Math.min(1440, preset.downMinutes || 25));
          this.focusMinutes = Math.max(1 / 60, Math.min(1440, preset.focusMinutes || 25));
          this.breakMinutes = Math.max(1 / 60, Math.min(1440, preset.breakMinutes || 5));
          this.repeat = preset.repeat; this.cycles = clampCycles(preset.cycles);
          const phases = normalizeNamedPhases(preset.phases);
          this.intervals = phases.length ? phases : [{ name: '', seconds: 1500 }];
          this.render();
        });
      })
      .addExtraButton(button => button.setIcon('trash-2').setTooltip('删除所选预设').setDisabled(this.selectedPreset < 0)
        .onClick(() => {
          const next = this.presets.filter((_, index) => index !== this.selectedPreset);
          void this.options.save({ countdownPresets: next }).then(() => { this.presets = next; this.selectedPreset = -1; this.presetName = ''; this.render(); }).catch((error: unknown) => { new Notice(error instanceof Error ? error.message : '无法删除预设'); });
        }));
    new Setting(root).setName('保存当前周期为预设').setDesc('同名预设会更新；包含名称、时长、顺序和重复规则。')
      .addText(text => text.setPlaceholder('预设名称').setValue(this.presetName).onChange(value => { this.presetName = value; }))
      .addButton(button => button.setButtonText('保存预设').onClick(() => {
        const name = this.presetName.trim();
        if (!name) { new Notice('请先填写预设名称'); return; }
        const preset: CountdownPreset = { name, baseNames: { ...this.baseNames }, mode: this.mode, downMinutes: this.downMinutes, focusMinutes: this.focusMinutes, breakMinutes: this.breakMinutes, repeat: this.repeat, cycles: this.cycles, phases: normalizeNamedPhases(this.intervals) };
        const next = [...this.presets];
        const existing = next.findIndex(item => item.name === name);
        if (existing < 0) next.push(preset); else next[existing] = preset;
        button.setDisabled(true);
        void this.options.save({ countdownPresets: next }).then(() => { this.presets = next; this.selectedPreset = existing < 0 ? next.length - 1 : existing; this.render(); new Notice('预设已保存'); }).catch((error: unknown) => { button.setDisabled(false); new Notice(error instanceof Error ? error.message : '无法保存预设'); });
      }));
  }

  private minutesField(
    parent: HTMLElement,
    name: string,
    read: () => number,
    write: (value: number) => void,
    key: 'down' | 'focus' | 'break',
  ): void {
    const row = new Setting(parent).setName(name).setDesc('时 / 分 / 秒，最短 1 秒')
      .addText(text => text.setPlaceholder('周期名称').setValue(this.baseNames[key]).onChange(value => { this.baseNames[key] = value; }));
    row.setClass('rtt-named-phase');
    const parts = [Math.floor(read() / 60), Math.floor(read() % 60), Math.round(read() * 60) % 60];
    const units = row.controlEl.createDiv({ cls: 'rtt-phase-units' });
    ['时', '分', '秒'].forEach((unit, index) => {
      const label = units.createEl('label', { cls: 'rtt-phase-unit' });
      label.createSpan({ text: unit });
      const input = label.createEl('input', { type: 'number' });
      input.min = '0'; input.max = index === 0 ? '24' : '59'; input.step = '1'; input.value = String(parts[index]);
      input.addEventListener('input', () => {
        parts[index] = Math.max(0, Math.min(index === 0 ? 24 : 59, Math.floor(Number(input.value) || 0)));
        write(Math.max(1, Math.min(86400, (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0))) / 60);
      });
    });
  }

  private renderPhases(root: HTMLElement): void {
    const list = root.createDiv({ cls: 'rtt-plan-phases' });
    this.intervals.forEach((phase, index) => {
      const row = new Setting(list)
        .setName(t('countdownSegmentN').replace('{n}', String(index + 1)))
        .setDesc('最短 1 秒，最长 24 小时')
        .addText(text => text.setPlaceholder('周期名称').setValue(phase.name).onChange(value => { phase.name = value; }));
      row.setClass('rtt-named-phase');
      const units = row.controlEl.createDiv({ cls: 'rtt-phase-units' });
      const parts = [Math.floor(phase.seconds / 3600), Math.floor(phase.seconds % 3600 / 60), phase.seconds % 60];
      ['时', '分', '秒'].forEach((unit, part) => {
        const label = units.createEl('label', { cls: 'rtt-phase-unit' });
        label.createSpan({ text: unit });
        const input = label.createEl('input', { type: 'number' });
        input.min = '0'; input.max = part === 0 ? '24' : '59'; input.step = '1'; input.value = String(parts[part]);
        input.addEventListener('input', () => {
          parts[part] = Math.max(0, Math.min(part === 0 ? 24 : 59, Math.floor(Number(input.value) || 0)));
          phase.seconds = Math.max(1, Math.min(86400, (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0)));
        });
      });
      row
        .addExtraButton(button => button
          .setIcon('copy')
          .setTooltip(t('countdownIntervalCopy'))
          .onClick(() => {
            this.intervals.splice(index + 1, 0, { ...phase });
            this.render();
          }))
        .addExtraButton(button => button
          .setIcon('trash-2')
          .setTooltip(t('countdownIntervalDelete'))
          .setDisabled(this.intervals.length <= 1)
          .onClick(() => {
            this.intervals.splice(index, 1);
            this.render();
          }));
      row.settingEl.dataset.reorderIndex = String(index);
      row.addExtraButton(button => {
        button.setIcon('grip-vertical').setTooltip('拖动排序 / Drag to reorder');
        bindPhaseReorder(list, row.settingEl, button.extraSettingsEl, index, 'y', (from, to) => {
          const [value] = this.intervals.splice(from, 1);
          if (value === undefined) return;
          this.intervals.splice(to, 0, value);
          this.render();
          this.contentEl.querySelector<HTMLElement>('[data-reorder-index="' + to + '"] .rtt-phase-drag')?.focus({ preventScroll: true });
        });
      });
    });
    new Setting(list).addButton(button => button
      .setButtonText(t('countdownIntervalAdd'))
      .onClick(() => {
        this.intervals.push({ name: '', seconds: 300 });
        this.render();
      }));
  }
}
