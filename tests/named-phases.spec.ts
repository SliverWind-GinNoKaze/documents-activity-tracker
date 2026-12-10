import { expect, test } from 'bun:test';
import { buildCountdownPlan, countdownConfigFrom, locatePhase } from '../src/core/countdown';
import { mergeSettings } from '../src/core/settings';

test('old minute plans remain unchanged after settings reload', () => {
 const settings = mergeSettings({countdownMode:'interval',countdownIntervals:[30,1,25]});
 expect(buildCountdownPlan(countdownConfigFrom(settings)).phases.map(p=>p.seconds)).toEqual([1800,60,1500]);
});
test('named seconds survive settings reload and use exact phase boundaries', () => {
 const settings = mergeSettings(JSON.parse(JSON.stringify({countdownMode:'interval',countdownPhases:[{name:'准备',seconds:1},{name:'复习',seconds:3661}]})));
 const plan = buildCountdownPlan(countdownConfigFrom(settings));
 expect(plan.phases).toEqual([{kind:'segment',name:'准备',seconds:1},{kind:'segment',name:'复习',seconds:3661}]);
 expect(locatePhase(plan,0).index).toBe(0);
 expect(locatePhase(plan,1).index).toBe(1);
 expect(locatePhase(plan,3662).completed).toBe(true);
});
test('regular and single countdowns accept one-second durations', () => {
 const settings = mergeSettings({countdownMode:'pomodoro',countdownRepeat:false,countdownBaseSeconds:{down:1,focus:1,break:2}});
 expect(buildCountdownPlan(countdownConfigFrom(settings)).phases.map(p=>p.seconds)).toEqual([1,2]);
 expect(buildCountdownPlan(countdownConfigFrom({...settings,countdownMode:'down'})).phases[0]?.seconds).toBe(1);
});
