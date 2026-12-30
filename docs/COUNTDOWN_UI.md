# Countdown plans and phase UI

- Plans support named phases and hour/minute/second inputs, with a one-second minimum. Legacy minute-based settings remain readable.
- Regular and irregular plans can be saved, loaded, updated and deleted as named presets. Editing a plan applies to the next run; an active plan remains frozen.
- Phase cards use readable minimum widths and duration-based growth. Completed cards use `--rtt-phase-completed-color` (default: theme green); accent colours avoid nearby green/cyan/yellow hues.
- Elapsed timeline portions share the completion colour, while future backgrounds have 30% opacity. A Lucide triangle probe tracks the actual fill boundary.
- Cards reuse ring running/paused icons; all status icons follow text colour. Completed cards use `circle-check-big`. Only running card backgrounds pulse; paused backgrounds stay still.
- Fullscreen ring icons scale with text. Flag edits retain scrolling. The tracker can open in a main tab, and settings categories use native Obsidian Setting controls.

## Validation

Type checking, API lint and build passed. The working tree passed 478 tests with one skipped real-data migration test. An isolated export of the staged changes passed 474 tests with one skipped test; unrelated working changes were excluded.

An independent empty Obsidian 1.15.1 vault verified preset persistence, second-level boundaries, frozen active plans, flag scrolling, card layout, completion/probe alignment, icon colours, running/paused transitions and enlarged fullscreen icons. Real touch-device dragging remains unverified.

个人库部署前备份了安装文件、运行状态和数据库；部署后核对暂停状态、四个标记、冻结方案、跳段偏移与累计时长保持一致。

## Pending: optional overtime continuation

The countdown panel has an opt-in continuation toggle (off by default). When enabled, the timer runs past its deadline, displays negative time, and marks the final phase yellow with an alarm-clock icon. The stop control pulses until the run is manually saved. Pauses freeze overtime, and saved duration/flags include overtime; disabling the option retains automatic completion.

Verified in the isolated test vault with 480 tests passing and one skipped. Not deployed to the personal vault; awaiting explicit deployment instruction.
