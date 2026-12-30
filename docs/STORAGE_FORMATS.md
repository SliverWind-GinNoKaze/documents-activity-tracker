# 三种保存方式

设置 → 数据与保存 → 保存方式：可选 Markdown 正文、Markdown + YAML（Bases）、SQLite；至少选一种，也支持三种同时保存。

- Markdown 正文：按天汇总为普通 Markdown 列表，不含 YAML Frontmatter。用 📄、⏱️、⏳ 区分文档、正计时、倒计时，🕒、🏁、⏱️ 显示开始、结束、时长。固定行内字段可以被 Dataview / Datacore 查询；任意标题和备注保留为普通文本，避免其中的括号破坏字段。
- Markdown + YAML：每条记录一个文件，使 Bases 能将每条记录作为独立行。多个活动汇总到一个属性文件也可以，但 Bases 的文件行将对应整个汇总文件，无法直接变为多条活动行。
- SQLite：手动保存时输出本设备的 SQLite 文件。

当前 `storageFormats` 是唯一生效的输出选择。旧 `saveMarkdown` 迁移为 `markdown-yaml`，绝不解释成正文；旧布尔值仅作为兼容镜像保留。新安装缺省为 SQLite。用户选择仅正文或仅 YAML 时不会输出 `.sqlite` 文件，但运行所需的本机查询缓存和防丢失变更日志仍工作。

手动保存时将所选文件输出到 `ActivityTracker/projections/<设备ID>/`：正文在 `markdown/auto-YYYY-MM-DD.md`，YAML 在 `records/`，SQLite 为 `records.sqlite`。自动检查点在本机 IndexedDB 中维护。更改选择不会删除用户此前生成的文件。所有记录仍按设备隔离输出，防止离线设备覆盖其它设备文件。

正文中的 `activity_key` 是 URL 编码后的原记录 ID；标题和备注在列表正文中保留。非显示的恢复注释保存原始 ID、暂停、Flag、阶段和文档事件，供本插件与 SQLite 相互转换使用。注释字段不是用户需要手动维护的设置。

## Dataview

将 FROM 改成本设备正文目录，避免同时查询多台设备的完整投影导致重复：

```dataview
TABLE WITHOUT ID
  activity.text AS 记录,
  activity.activity_type AS 类型,
  activity.started_at AS 开始,
  activity.ended_at AS 结束,
  activity.duration_seconds AS 秒数
FROM "ActivityTracker/projections/设备ID/markdown"
FLATTEN file.lists AS activity
WHERE activity.activity_type
SORT activity.started_at ASC
```

## Datacore

```datacorejsx
return function ActivityRecords() {
  const records = dc.useQuery('@list-item and path("ActivityTracker/projections/设备ID/markdown") and exists(activity_type)');
  return <dc.Table rows={records} columns={[
    {id: "记录", value: row => row.$cleantext},
    {id: "类型", value: row => row.value("activity_type")},
    {id: "开始", value: row => row.value("started_at")},
    {id: "秒数", value: row => row.value("duration_seconds")}
  ]} />;
}
```

语法参考：[Dataview 行内字段](https://blacksmithgu.github.io/obsidian-dataview/annotation/add-metadata/)、[Datacore 字段](https://blacksmithgu.github.io/datacore/data/fields)、[Datacore 列表项](https://blacksmithgu.github.io/datacore/data/blocks)。
