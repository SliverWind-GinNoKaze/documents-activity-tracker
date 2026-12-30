import { selectCountdownOvertimeSeconds } from '../src/core/selectors';
/**
 * Countdown modes / 倒计时
 *
 * Three modes share one model: a run is a sequence of fixed-length phases. What is pinned here is
 * the part that is easy to get wrong — where a phase boundary falls, what a paused run reports, and
 * that a finished run is recorded at its planned length rather than a tick late.
 */

import { describe, expect, it } from 'bun:test';

import {
  buildCountdownPlan,
  clampCycles,
  clampMinutes,
  computeCountdownFlowState,
  computePhaseColumnSpans,
  countdownConfigFrom,
  locatePhase,
  planTotalSeconds,
  type CountdownConfig,
} from '../src/core/countdown';
import { DEFAULT_SETTINGS } from '../src/core/defaults';
import { createInitialState } from '../src/core/reducer';
import type { PluginSettings } from '../src/core/types';
import { CountdownTimerService } from '../src/services/CountdownTimerService';
import { TimerStore } from '../src/services/TimerStore';
import { CapturingLogger, FakeClock, testDeps } from './helpers/fake-clock';
import { MemoryHistory } from './helpers/memory-history';

function config(overrides: Partial<CountdownConfig> = {}): CountdownConfig {
  return {
    mode: 'down',
    downMinutes: 25,
    focusMinutes: 25,
    breakMinutes: 5,
    cycles: 4,
    repeat: false,
    intervals: [25, 5, 25],
    ...overrides,
  };
}

describe('buildCountdownPlan / 生成方案', () => {
  it('倒计时＝一段', () => {
    const plan = buildCountdownPlan(config());
    expect(plan.mode).toBe('down');
    expect(plan.phases).toEqual([{ kind: 'focus', seconds: 1500 }]);
    expect(planTotalSeconds(plan)).toBe(1500);
  });

  it('番茄钟单周期＝专注 + 休息，忽略轮数', () => {
    const plan = buildCountdownPlan(config({ mode: 'pomodoro', repeat: false, cycles: 9 }));
    expect(plan.phases.map((p) => p.kind)).toEqual(['focus', 'break']);
    expect(plan.phases.map((p) => p.seconds)).toEqual([1500, 300]);
  });

  it('番茄钟重复＝按轮数连排，末轮休息保留', () => {
    const plan = buildCountdownPlan(config({ mode: 'pomodoro', repeat: true, cycles: 3 }));
    expect(plan.phases).toHaveLength(6);
    expect(plan.phases.map((p) => p.kind)).toEqual([
      'focus', 'break', 'focus', 'break', 'focus', 'break',
    ]);
  });

  it('不规则周期按顺序展开', () => {
    const plan = buildCountdownPlan(config({ mode: 'interval', intervals: [10, 20, 30] }));
    expect(plan.phases.map((p) => p.seconds)).toEqual([600, 1200, 1800]);
    expect(plan.phases.every((p) => p.kind === 'segment')).toBe(true);
  });

  it('删空的分段表回到默认值，而不是留下跑不起来的方案', () => {
    const plan = buildCountdownPlan(config({ mode: 'interval', intervals: [] }));
    expect(plan.phases.length).toBeGreaterThan(0);
  });
});

describe('输入夹取 / clamping', () => {
  it('分钟数至少 1、至多一天', () => {
    expect(clampMinutes(0, 25)).toBe(1);
    expect(clampMinutes(-5, 25)).toBe(1);
    expect(clampMinutes(99999, 25)).toBe(24 * 60);
    expect(clampMinutes(Number.NaN, 25)).toBe(25);
    expect(clampMinutes('30', 25)).toBe(30);
  });

  it('轮数至少 1', () => {
    expect(clampCycles(0)).toBe(1);
    expect(clampCycles(-3)).toBe(1);
    expect(clampCycles(Number.NaN)).toBe(4);
  });

  it('从设置里读出的配置经过同一套夹取', () => {
    const parsed = countdownConfigFrom({ ...DEFAULT_SETTINGS, countdownMinutes: 0 });
    expect(parsed.downMinutes).toBe(1);
  });
});

describe('locatePhase / 段边界', () => {
  const plan = buildCountdownPlan(config({ mode: 'pomodoro', repeat: true, cycles: 2 }));

  it('第 0 秒属于第一段', () => {
    const position = locatePhase(plan, 0);
    expect(position.index).toBe(0);
    expect(position.remaining).toBe(1500);
    expect(position.completed).toBe(false);
  });

  it('整段结束的那一刻才切到下一段', () => {
    expect(locatePhase(plan, 1499).index).toBe(0);
    expect(locatePhase(plan, 1500).index).toBe(1);
    expect(locatePhase(plan, 1500).phaseElapsed).toBe(0);
  });

  it('段内位置与剩余同时正确', () => {
    const position = locatePhase(plan, 1600);
    expect(position.index).toBe(1);
    expect(position.phaseElapsed).toBe(100);
    expect(position.remaining).toBe(200);
  });

  it('跑完之后停在最后一段且标记完成', () => {
    const total = planTotalSeconds(plan);
    const position = locatePhase(plan, total + 30);
    expect(position.completed).toBe(true);
    expect(position.remaining).toBe(0);
    expect(position.elapsed).toBe(total);
  });

  it('负数视为 0', () => {
    expect(locatePhase(plan, -10).elapsed).toBe(0);
  });
});

/** Assemble a countdown service over a fake clock. */
function setup(overrides: Partial<PluginSettings> = {}) {
  const clock = new FakeClock('2026-09-15T10:00:00');
  const logger = new CapturingLogger();
  const { deps } = testDeps(clock, logger);
  const store = new TimerStore(deps, createInitialState(deps));
  const history = new MemoryHistory();

  let idCounter = 0;
  const countdown = new CountdownTimerService({
    store,
    history,
    clock,
    log: logger,
    newId: () => `cd-${++idCounter}`,
    continueAfterEnd: () => overrides.countdownOvertimeEnabled === true,
  });

  return { clock, logger, store, history, countdown, overrides };
}

describe('CountdownTimerService / 计时与落库', () => {
  it('开始后按墙钟推进，并把方案冻结进状态', () => {
    const { clock, store, countdown } = setup();
    const plan = buildCountdownPlan(config());
    expect(countdown.start(plan)).toBe(true);

    expect(store.getState().countdown.plan).toEqual(plan);
    clock.advanceSeconds(90);
    expect(countdown.elapsedSeconds()).toBe(90);
    expect(countdown.position()?.remaining).toBe(1410);
  });

  it('运行中同一时刻不能开第二次', () => {
    const { countdown } = setup();
    expect(countdown.start(buildCountdownPlan(config()))).toBe(true);
    expect(countdown.start(buildCountdownPlan(config()))).toBe(false);
  });

  it('空方案不开始', () => {
    const { countdown } = setup();
    expect(countdown.start({ mode: 'interval', phases: [] })).toBe(false);
    expect(countdown.isActive()).toBe(false);
  });

  it('暂停让剩余时间冻住', () => {
    const { clock, countdown } = setup();
    countdown.start(buildCountdownPlan(config()));
    clock.advanceSeconds(60);
    countdown.pause();
    clock.advanceSeconds(120);
    expect(countdown.elapsedSeconds()).toBe(60);
    expect(countdown.position()?.remaining).toBe(1440);

    countdown.resume();
    clock.advanceSeconds(30);
    expect(countdown.elapsedSeconds()).toBe(90);
  });

  it('跳过本段立刻进入下一段，已计时长不变', () => {
    const { clock, countdown } = setup();
    countdown.start(buildCountdownPlan(config({ mode: 'pomodoro', repeat: true, cycles: 2 })));
    clock.advanceSeconds(300);
    expect(countdown.position()?.index).toBe(0);

    expect(countdown.skipPhase()).toBe(true);
    expect(countdown.position()?.index).toBe(1);
    expect(countdown.position()?.phaseElapsed).toBe(0);
    //  跳过的只是本段剩余的等待，不是已经跑过的时间
    expect(countdown.elapsedSeconds()).toBe(300);

    clock.advanceSeconds(30);
    expect(countdown.elapsedSeconds()).toBe(330);
    expect(countdown.position()?.index).toBe(1);
  });

  it('跳过最后一段按完成收尾，但只记真实已计时长', async () => {
    const { clock, countdown } = setup();
    countdown.start(buildCountdownPlan(config({ downMinutes: 25 })));
    clock.advanceSeconds(120);

    expect(countdown.skipPhase()).toBe(true);
    expect(countdown.isComplete()).toBe(true);

    const session = await countdown.stop('');
    expect(session?.completed).toBe(true);
    expect(session?.plannedSeconds).toBe(1500);
    expect(session?.durationSeconds).toBe(120);
  });

  it('跑完后保存的长度夹到计划值，并标记完成', async () => {
    const { clock, history, countdown } = setup();
    countdown.start(buildCountdownPlan(config({ downMinutes: 1 })));

    //  Tick 晚到 4 秒：记录仍应是 60 秒，而不是 64
    clock.advanceSeconds(64);
    expect(countdown.isComplete()).toBe(true);

    const session = await countdown.stop('');
    expect(session).not.toBeNull();
    expect(session?.durationSeconds).toBe(60);
    expect(session?.plannedSeconds).toBe(60);
    expect(session?.completed).toBe(true);
    expect(session?.mode).toBe('down');
    expect(session?.endTime).toBe('2026-09-15 10:01:00');
    expect(history.getCountdownSessions()).toHaveLength(1);
  });

  it('跳段保留毫秒，完成后等待备注不会延长记录', async () => {
    const { clock, countdown } = setup();
    countdown.start(buildCountdownPlan(config({ downMinutes: 25 })));
    clock.advance(120_500);
    countdown.skipPhase();
    clock.advanceSeconds(90);
    const session = await countdown.stop('late note');
    expect(session?.durationMs).toBe(120_500);
    expect(session?.endTime).toBe('2026-09-15 10:02:00');
  });

  it('完成后的暂停和继续不延长结束时间，完成前的暂停保留', async () => {
    const { clock, countdown } = setup();
    countdown.start(buildCountdownPlan(config({ downMinutes: 1 })));
    clock.advanceSeconds(20);
    countdown.pause();
    clock.advanceSeconds(30);
    countdown.resume();
    clock.advanceSeconds(50);
    countdown.pause();
    clock.advanceSeconds(20);
    countdown.resume();
    clock.advanceSeconds(10);
    const session = await countdown.stop('');
    expect(session?.durationSeconds).toBe(60);
    expect(session?.endTime).toBe('2026-09-15 10:01:30');
    expect(session?.pauses).toEqual([{ from: '2026-09-15 10:00:20', to: '2026-09-15 10:00:50' }]);
  });

  it('提前停止记的是实际时长，并标明未完成', async () => {
    const { clock, countdown } = setup();
    countdown.start(buildCountdownPlan(config()));
    clock.advanceSeconds(300);
    const session = await countdown.stop('写周报');

    expect(session?.durationSeconds).toBe(300);
    expect(session?.completed).toBe(false);
    expect(session?.note).toBe('写周报');
  });

  it('停止后回到空闲，方案清空', async () => {
    const { countdown, store } = setup();
    countdown.start(buildCountdownPlan(config()));
    await countdown.stop('');
    expect(store.getState().countdown.status).toBe('idle');
    expect(store.getState().countdown.plan).toBeNull();
  });

  it('标记记下净秒数与所在段', () => {
    const { clock, countdown } = setup();
    countdown.start(buildCountdownPlan(config({ mode: 'pomodoro', repeat: true, cycles: 2 })));
    clock.advanceSeconds(1600);

    const mark = countdown.flag('休息中');
    expect(mark?.atSeconds).toBe(1600);
    expect(mark?.phase).toBe(2);
    expect(countdown.flags()).toHaveLength(1);
  });

  it('暂停中打标记，净秒数不动', () => {
    const { clock, countdown } = setup();
    countdown.start(buildCountdownPlan(config()));
    clock.advanceSeconds(120);
    countdown.pause();
    clock.advanceSeconds(60);
    expect(countdown.flag()?.atSeconds).toBe(120);
  });

  it('暂停中停止时补上未闭合的那段暂停', async () => {
    const { clock, countdown } = setup();
    countdown.start(buildCountdownPlan(config()));
    clock.advanceSeconds(60);
    countdown.pause();
    clock.advanceSeconds(40);
    const session = await countdown.stop('');
    expect(session?.pauses).toHaveLength(1);
  });

  it('与正计时分表：倒计时的记录不会出现在手动记录里', async () => {
    const { clock, history, countdown } = setup();
    countdown.start(buildCountdownPlan(config()));
    clock.advanceSeconds(60);
    await countdown.stop('');

    expect(history.getCountdownSessions()).toHaveLength(1);
    expect(history.getManualSessions()).toHaveLength(0);
  });

  it('丢弃不落库', () => {
    const { clock, history, countdown } = setup();
    countdown.start(buildCountdownPlan(config()));
    clock.advanceSeconds(60);
    countdown.discard();

    expect(countdown.isActive()).toBe(false);
    expect(history.getCountdownSessions()).toHaveLength(0);
  });
});

describe('computeCountdownFlowState / 方案流程图进度与时间端点', () => {
  it('空闲时起点为现在，终点按总时长预览，进度为 0', () => {
    const { clock, store } = setup();
    const plan = buildCountdownPlan(config({ mode: 'pomodoro', focusMinutes: 25, breakMinutes: 5 }));
    const now = clock.now();
    const flow = computeCountdownFlowState(plan, store.getState().countdown, now);

    expect(flow.active).toBe(false);
    expect(flow.startMs).toBe(now);
    expect(flow.finishMs).toBe(now + 1800 * 1000);
    expect(flow.progressPct).toBe(0);
    expect(flow.completed).toBe(false);
  });

  it('开始后锁定开始时间不刷新，进度随净计时推进', () => {
    const { clock, store, countdown } = setup();
    const plan = buildCountdownPlan(config({ downMinutes: 20 }));
    const startedAtMs = clock.now();
    countdown.start(plan);

    clock.advanceSeconds(300); // 5 min of 20 min = 25%
    const flow = computeCountdownFlowState(plan, store.getState().countdown, clock.now());

    expect(flow.active).toBe(true);
    expect(flow.status).toBe('running');
    expect(flow.startMs).toBe(startedAtMs);
    expect(flow.finishMs).toBe(startedAtMs + 1200 * 1000);
    expect(flow.progressPct).toBeCloseTo(25, 2);
  });

  it('暂停不计入进度且暂停期间预计结束时间保持冻结，继续计时后刷新预计结束时间', () => {
    const { clock, store, countdown } = setup();
    const plan = buildCountdownPlan(config({ downMinutes: 20 }));
    const startedAtMs = clock.now();
    countdown.start(plan);

    clock.advanceSeconds(300); // 5 min elapsed (25%)
    countdown.pause();

    // 暂停 10 分钟期间：开始时间不变、进度不动、预计完成时间仍冻结在旧值
    clock.advanceSeconds(600);
    const whilePaused = computeCountdownFlowState(plan, store.getState().countdown, clock.now());
    expect(whilePaused.status).toBe('paused');
    expect(whilePaused.startMs).toBe(startedAtMs);
    expect(whilePaused.progressPct).toBeCloseTo(25, 2);
    expect(whilePaused.finishMs).toBe(startedAtMs + 1200 * 1000);

    // 继续计时后：开始时间仍固定，预计完成时间顺延 10 分钟，进度从 25% 继续走
    countdown.resume();
    const rightAfterResume = computeCountdownFlowState(plan, store.getState().countdown, clock.now());
    expect(rightAfterResume.status).toBe('running');
    expect(rightAfterResume.startMs).toBe(startedAtMs);
    expect(rightAfterResume.finishMs).toBe(startedAtMs + (1200 + 600) * 1000);
    expect(rightAfterResume.progressPct).toBeCloseTo(25, 2);

    clock.advanceSeconds(300); // 10 min net elapsed (50%)
    const afterRunningMore = computeCountdownFlowState(plan, store.getState().countdown, clock.now());
    expect(afterRunningMore.startMs).toBe(startedAtMs);
    expect(afterRunningMore.finishMs).toBe(startedAtMs + (1200 + 600) * 1000);
    expect(afterRunningMore.progressPct).toBeCloseTo(50, 2);
  });

  it('跳过本段后进度对齐到下一段列宽起点，预计完成时间相应提前', () => {
    const { clock, store, countdown } = setup();
    const plan = buildCountdownPlan(config({ mode: 'pomodoro', focusMinutes: 25, breakMinutes: 5 }));
    const startedAtMs = clock.now();
    countdown.start(plan);

    clock.advanceSeconds(300); // 5 min into 25-min focus
    countdown.skipPhase(); // skips remaining 20 min (1200s)

    const spans = computePhaseColumnSpans(plan);
    const expectedPct = (spans[0]! / (spans[0]! + spans[1]!)) * 100;
    const flow = computeCountdownFlowState(plan, store.getState().countdown, clock.now());

    expect(flow.startMs).toBe(startedAtMs);
    expect(flow.finishMs).toBe(startedAtMs + (300 + 300) * 1000);
    expect(flow.progressPct).toBeCloseTo(expectedPct, 2);
  });

  it('带毫秒偏移跳段后立即进入下一段，暂停中跳过最后一段也能立即完赛', async () => {
    const { clock, countdown } = setup();
    const plan = buildCountdownPlan(config({ mode: 'pomodoro', focusMinutes: 25, breakMinutes: 5 }));
    countdown.start(plan);

    // 停在非整秒处（2.5 秒）跳过第一段，position 必须立刻落到第 2 段而不是停在第 1 段
    clock.advance(2500);
    expect(countdown.skipPhase()).toBe(true);
    const nextPos = countdown.position();
    expect(nextPos?.index).toBe(1);
    expect(nextPos?.remaining).toBe(300);
    expect(nextPos?.completed).toBe(false);

    // 暂停后再跳过最后一段，即使暂停不推进时钟也必须立刻判完赛
    clock.advance(1250);
    countdown.pause();
    clock.advanceSeconds(60);
    expect(countdown.skipPhase()).toBe(true);
    expect(countdown.isComplete()).toBe(true);

    const saved = await countdown.stop('done');
    expect(saved?.completed).toBe(true);
    expect(saved?.durationMs).toBe(3750);
    expect(saved?.pauses).toHaveLength(1);
  });

  it('打标记保留毫秒精度 / flag preserves millisecond precision in state and saved session', async () => {
    const { clock, countdown } = setup();
    const plan = buildCountdownPlan(config({ downMinutes: 10 }));
    countdown.start(plan);

    clock.advance(1540);
    const mark = countdown.flag('point-1');
    expect(mark?.atMs).toBe(1540);
    expect(countdown.flags()[0]?.atMs).toBe(1540);

    const saved = await countdown.stop('');
    expect(saved?.flags[0]?.atMs).toBe(1540);
  });
});

describe('overtime continuation / 超时续计', () => {
  it('counts overtime but freezes during a pause, saving real duration and late flags', async () => {
    const { countdown, clock, store } = setup({ countdownOvertimeEnabled: true });
    countdown.start({ mode: 'down', phases: [{kind: 'focus', seconds: 60}] });
    clock.advanceSeconds(80); countdown.flag('超时标记'); countdown.pause();
    expect(selectCountdownOvertimeSeconds(store.getState(), clock.now(), true)).toBe(20);
    clock.advanceSeconds(40);
    expect(selectCountdownOvertimeSeconds(store.getState(), clock.now(), true)).toBe(20);
    countdown.resume(); clock.advanceSeconds(10);
    const session = await countdown.stop('manual');
    expect(session?.durationSeconds).toBe(90);
    expect(session?.flags[0]?.label).toBe('超时标记');
    expect(session?.endTime).toBe('2026-09-15 10:02:10');
  });
  it('skip offsets affect the deadline, not the saved real elapsed time', async () => {
    const { countdown, clock, store } = setup({ countdownOvertimeEnabled: true });
    countdown.start({ mode: 'interval', phases: [{kind: 'segment', seconds:30},{kind:'segment',seconds:30}] });
    clock.advanceSeconds(10); countdown.skipPhase(); clock.advanceSeconds(40);
    expect(selectCountdownOvertimeSeconds(store.getState(),clock.now(),true)).toBe(10);
    expect(selectCountdownOvertimeSeconds(store.getState(),clock.now(),false)).toBeNull();
    expect((await countdown.stop(''))?.durationSeconds).toBe(50);
  });
});
