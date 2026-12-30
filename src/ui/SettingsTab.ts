/**
 * Settings tab
 *
 *      The two write-only legacy knobs (autoSaveInterval / trackingMode) are no longer
 *      shown: a control on screen must actually be wired to something.
 *
 */

import {
  Notice,
  PluginSettingTab,
  type SettingDefinition,
  type SettingDefinitionItem,
  type SettingDefinitionGroup,
  type App,
  type Plugin,
} from 'obsidian';

import { t } from '../core/i18n';
import { isPluginViewKey, pluginViewLabel } from '../core/activePath';
import { withEntryIgnored } from '../core/ignoreTargets';
import { metricById, normalizeSelection, optionsForSlot } from '../core/statusMetrics';
import { STORAGE_FORMATS, type StorageFormat } from '../core/storageFormats';
import type { PluginSettings } from '../core/types';

/** Settings tab dependencies. */
export interface SettingsTabDeps {
  settings: () => PluginSettings;
  /** persist and apply */
  save: (patch: Partial<PluginSettings>) => Promise<void>;
  /** 整表替换忽略列表；装配层负责解除被移除条目的自动开始压制 / replace the ignore list */
  setIgnoredTargets: (next: string[]) => Promise<void>;

  databasePath: () => string;
  /** the legacy JSON path */
  legacyPath: () => string;
}

export class ReadTimeSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    plugin: Plugin,
    private readonly deps: SettingsTabDeps,
  ) {
    super(app, plugin);
  }

  /** 只有联动选项或列表改变时才重建 / Rebuild only for dependent lists and rollback. */
  private refresh(): void {
    const positions = new Map<HTMLElement, number>();
    for (let el: HTMLElement | null = this.containerEl; el; el = el.parentElement) {
      positions.set(el, el.scrollTop);
    }
    this.update();
    for (const [el, top] of positions) if (el.isConnected) el.scrollTop = top;
  }

  private save(patch: Partial<PluginSettings>, onSaved?: () => void): void {
    void this.deps
      .save(patch)
      .then(onSaved)
      .catch(() => {
        // 保存队列已通知失败，恢复回滚后的控件 / The queue notifies on failure. Restore the saved values.
        this.refresh();
      });
  }

  private changeIgnored(entry: string, ignored: boolean): void {
    const next = withEntryIgnored(this.deps.settings().ignoredTargets ?? [], entry, ignored);
    void this.deps.setIgnoredTargets(next).then(
      () => this.refresh(),
      () => this.refresh(),
    );
  }

  private ignoredGroups(settings: PluginSettings): SettingDefinitionGroup[] {
    const ignored = settings.ignoredTargets ?? [];
    const views = [...new Set([...(settings.knownViewTargets ?? []), ...ignored.filter(isPluginViewKey)])];
    const entries = ignored.filter((entry) => !isPluginViewKey(entry));
    const groups: SettingDefinitionGroup[] = [
      {
        type: 'group',
        heading: t('ignoredSection'),
        items: [{ name: t('ignoredSectionDesc'), desc: views.length || entries.length ? '' : t('ignoredNone') }],
      },
    ];
    if (views.length)
      groups.push({
        type: 'group',
        heading: t('ignoredKnownViews'),
        items: [
          { name: t('ignoredKnownViewsDesc') },
          ...views.map((view): SettingDefinition => ({
            id: view,
            name: pluginViewLabel(view),
            desc: view,
            render: (row) => {
              row.addToggle((toggle) =>
                toggle.setValue(!ignored.includes(view)).onChange((enabled) => this.changeIgnored(view, !enabled)),
              );
            },
          })),
        ],
      });
    if (entries.length)
      groups.push({
        type: 'group',
        heading: t('ignoredEntries'),
        items: entries.map((entry) => ({
          id: entry,
          name: entry.replace(/\/+$/, ''),
          desc: entry.endsWith('/') ? t('ignoredFolderTag') : t('ignoredNoteTag'),
          render: (row) => {
            row.addExtraButton((button) =>
              button
                .setIcon('rotate-ccw')
                .setTooltip(t('ignoredRemove'))
                .onClick(() => this.changeIgnored(entry, false)),
            );
          },
        })),
      });
    return groups;
  }

  private formatRows(settings: PluginSettings): SettingDefinition[] {
    const labels: Record<StorageFormat, [string, string]> = {
      markdown: ['Markdown 正文', '按天汇总，用 emoji 与行内字段展示；支持 Dataview / Datacore 查询。'],
      'markdown-yaml': ['Markdown + YAML（Bases）', '每条记录一个带属性的文件，生成对应 Bases 表格。'],
      sqlite: ['SQLite', '输出本设备的 SQLite 文件。'],
    };
    const selected = new Set(settings.storageFormats);
    return STORAGE_FORMATS.map((format) => ({
      name: labels[format][0],
      desc: labels[format][1],
      render: (row) => {
        row.addToggle((toggle) =>
          toggle.setValue(selected.has(format)).onChange((enabled) => {
            if (!enabled && selected.size === 1 && selected.has(format)) {
              toggle.setValue(true);
              new Notice('请至少保留一种保存方式');
              return;
            }
            if (enabled) selected.add(format);
            else selected.delete(format);
            this.save({ storageFormats: STORAGE_FORMATS.filter((item) => selected.has(item)) });
          }),
        );
      },
    }));
  }

  /** 原生子页共用搜索索引和渲染定义 / Native pages share one definition for rendering and search. */
  override getSettingDefinitions(): SettingDefinitionItem[] {
    const s = this.deps.settings();
    const toggle = (
      name: string,
      desc: string,
      value: boolean,
      change: (enabled: boolean) => void,
    ): SettingDefinition => ({
      name,
      desc,
      render: (row) => {
        row.addToggle((input) => input.setValue(value).onChange(change));
      },
    });
    const select = (
      name: string,
      desc: string,
      options: Record<string, string>,
      value: string,
      change: (next: string) => void,
    ): SettingDefinition => ({
      name,
      desc,
      render: (row) => {
        row.addDropdown((input) => {
          input.selectEl.setAttribute('aria-label', name);
          input.addOptions(options).setValue(value).onChange(change);
        });
      },
    });
    const slots = normalizeSelection(s.statusBarMetrics);
    const metrics = slots.map((value, index) => {
      const options: Record<string, string> = { '': t('statusBarNone') };
      for (const id of optionsForSlot(slots, index)) {
        const metric = metricById(id);
        if (metric) options[id] = t(metric.labelKey);
      }
      return select(t('statusBarSlot').replace('{n}', String(index + 1)), '', options, value, (next) => {
        const updated = normalizeSelection(this.deps.settings().statusBarMetrics);
        updated[index] = next;
        this.save({ statusBarMetrics: updated }, () => this.refresh());
      });
    });

    return [
      {
        type: 'page',
        id: 'general',
        name: '计时与追踪',
        desc: '功能开关、自动开始与文档追踪',
        items: [
          toggle(
            t('settingDocumentTracking'),
            t('settingDocumentTrackingDesc'),
            s.documentTrackingEnabled !== false,
            (documentTrackingEnabled) => this.save({ documentTrackingEnabled }),
          ),
          toggle(
            t('settingManualTimer'),
            t('settingManualTimerDesc'),
            s.manualTimerEnabled !== false,
            (manualTimerEnabled) => this.save({ manualTimerEnabled }),
          ),
          select(
            t('autoStart'),
            t('autoStartDesc'),
            {
              always: t('autoStartAlways'),
              'start-only': t('autoStartStartOnly'),
              'return-only': t('autoStartReturnOnly'),
              manual: t('autoStartManual'),
            },
            s.autoStartMode,
            (autoStartMode) => {
              const exitAmbient = this.deps.settings().ambientTracking && autoStartMode !== 'always';
              this.save(
                { autoStartMode, ...(exitAmbient ? { ambientTracking: false, singleThreadTracking: true } : {}) },
                () => {
                  if (exitAmbient) new Notice(t('ambientExited'));
                },
              );
            },
          ),
          {
            name: t('minRead'),
            desc: t('minReadDesc'),
            render: (row) => {
              row.addText((input) => {
                input.inputEl.inputMode = 'numeric';
                input.setValue(String(s.minReadSeconds)).onChange((value) => {
                  const seconds = Number(value);
                  if (Number.isSafeInteger(seconds) && seconds >= 0) this.save({ minReadSeconds: seconds });
                });
              });
            },
          },
          { name: t('settingCountUnfocusedMoved') },
          toggle(
            t('settingMobileMultiWindow'),
            t('settingMobileMultiWindowDesc'),
            s.mobileMultiWindow === true,
            (mobileMultiWindow) => this.save({ mobileMultiWindow }),
          ),
          toggle(
            t('settingCountPluginViews'),
            t('settingCountPluginViewsDesc'),
            s.countPluginViewsAsReading !== false,
            (countPluginViewsAsReading) => this.save({ countPluginViewsAsReading }),
          ),
        ],
      },
      {
        type: 'page',
        id: 'countdown',
        name: t('settingCountdown'),
        desc: t('settingCountdownDesc'),
        items: [
          toggle('全屏圆环顶部显示过程图', '', s.countdownFocusFlow, (countdownFocusFlow) =>
            this.save({ countdownFocusFlow }),
          ),
          toggle(
            t('countdownEnabledToggle'),
            t('countdownEnabledToggleDesc'),
            s.countdownTimerEnabled !== false,
            (countdownTimerEnabled) => this.save({ countdownTimerEnabled }),
          ),
          toggle(
            t('countdownPromptNote'),
            t('countdownPromptNoteDesc'),
            s.countdownPromptNote === true,
            (countdownPromptNote) => this.save({ countdownPromptNote }),
          ),
        ],
      },
      {
        type: 'page',
        id: 'storage',
        name: '数据与保存',
        desc: '落盘时机与数据库路径',
        items: [
          {
            name: '自动保存与同步',
            desc: '活动先存本机，增量日志在笔记同步空闲后分批发布。手动保存时才生成所选格式的文件。',
          },
          toggle(
            t('perDeviceSettings'),
            t('perDeviceSettingsDesc'),
            s.perDeviceSettings === true,
            (perDeviceSettings) => this.save({ perDeviceSettings }),
          ),
          { type: 'group', heading: '保存方式（至少选择一种）', items: this.formatRows(s) },
          select(
            '本设备历史写入方式',
            '按日合并每 5 分钟尝试发布，所有设备需升级。独立批次兼容旧版。本机模式暂停收发和文件输出，切回同步后会补发积压记录。',
            { daily: '按日合并', batches: '独立批次', local: '本机保存（暂停同步）' },
            s.journalMode,
            (journalMode) => {
              if (journalMode === 'daily' || journalMode === 'local' || journalMode === 'batches')
                this.save({ journalMode });
            },
          ),
          toggle(
            '版本历史',
            '保留增量恢复标记。关闭不移除同步所需的变更与删除信息。',
            s.versionHistoryEnabled,
            (versionHistoryEnabled) => this.save({ versionHistoryEnabled }),
          ),
          select(
            '历史列表条数',
            '仅限制显示条数，不删除尚可能被离线设备引用的日志。',
            { '50': '50', '100': '100', '300': '300', '1000': '1000' },
            String(s.versionHistoryLimit),
            (value) => this.save({ versionHistoryLimit: Number(value) }),
          ),
          {
            name: '自动同步目录',
            desc: s.syncRoot + '（请允许此目录参与文件同步；插件自动排除自身数据的活动追踪）',
          },
          {
            name: '旧 SQLite 迁移来源',
            desc: '首次从此路径只读导入，之后使用本机缓存与同步日志。此路径不会被新版自动覆盖。',
            render: (row) => {
              row.addText((input) =>
                input.setValue(s.dataFilePath).onChange((value) => this.save({ dataFilePath: value.trim() })),
              );
            },
          },
          { name: '旧 SQLite 来源 / Legacy SQLite source', desc: this.deps.databasePath() },
          {
            name: '旧数据文件 / Legacy data file',
            desc: this.deps.legacyPath() + '（不会被读取或迁移 / never read or migrated）',
          },
        ],
      },
      {
        type: 'page',
        id: 'appearance',
        name: '显示与顶栏',
        desc: '时间格式、顶栏标签与状态栏',
        items: [
          select(
            '顶栏按钮标签显示时机',
            '',
            {
              always: '始终显示',
              interactive: '仅在选中和浮动/长按时显示',
              selected: '仅在选中时显示',
              held: '仅在浮动/长按时显示',
              never: '不显示',
            },
            s.panelLabelMode,
            (panelLabelMode) => this.save({ panelLabelMode }),
          ),
          select(
            t('displayMode'),
            t('displayModeDesc'),
            { compact: t('displayCompact'), precise: t('displayPrecise') },
            s.timeDisplayMode,
            (timeDisplayMode) => this.save({ timeDisplayMode }),
          ),
          toggle(t('useIconize'), t('useIconizeDesc'), s.useIconize !== false, (useIconize) =>
            this.save({ useIconize }),
          ),
          {
            type: 'group',
            heading: t('settingStatusBar'),
            items: [
              { name: t('settingStatusBarDesc') },
              toggle(
                t('settingStatusBarIcons'),
                t('settingStatusBarIconsDesc'),
                s.statusBarIconsOnly === true,
                (statusBarIconsOnly) => this.save({ statusBarIconsOnly }),
              ),
              ...metrics,
            ],
          },
        ],
      },
      {
        type: 'page',
        id: 'filters',
        name: '过滤与排除',
        desc: '追踪范围与忽略列表',
        items: [
          select(
            t('filterMode'),
            t('filterModeDesc'),
            { blacklist: t('filterModeBlacklist'), whitelist: t('filterModeWhitelist') },
            s.filterMode,
            (filterMode) => this.save({ filterMode }),
          ),
          {
            name: t('filterPatterns'),
            desc: t('filterPatternsDesc'),
            render: (row) => {
              row.addTextArea((input) => {
                input.inputEl.rows = 6;
                input.setValue(s.filterPatterns).onChange((filterPatterns) => this.save({ filterPatterns }));
              });
            },
          },
          ...this.ignoredGroups(s),
        ],
      },
    ];
  }
}
