# @vibeinging/agh-canvas-tools

Session-scoped, versioned Canvas 与本地单文件 Site 工具集。向每个 Agent 会话提供 `canvas_inspect`、`canvas_create`、`canvas_edit` 与 `canvas_suggest` 四个工具，覆盖版本化文档、代码画布和本地单文件 HTML Site。

## 存储模型

上游包把全部操作委托给桌面产品宿主服务（`canvasInspect` / `canvasCreate` / `canvasEdit` / `canvasSuggest`）。AGH 没有该宿主服务，而画布存储属于产品业务逻辑，因此本插件自带存储：

```
<rootDir>/<sessionId>/<canvasId>/canvas.json
```

- `rootDir` 默认取环境变量 `AGH_CANVAS_DIR`，否则为当前工作目录下的 `.agh-canvases`。调用工具时也可用 `rootDir` 参数覆盖。
- 每次保存都会追加一个不可变版本（`version_id`），历史版本只读。
- 建议（suggestion）是与画布内容分离的待审阅记录，`canvas_suggest` 不会修改内容。
- 写入使用临时文件加原子 `rename`，不会产生半截文件。

## 工具

| 工具 | 说明 |
| --- | --- |
| `canvas_inspect` | 读取画布内容与当前不可变版本号；编辑或建议前必须先检查。 |
| `canvas_create` | 创建 `document`、`code` 或 `site` 画布；Site 必须是完整单文件 HTML。 |
| `canvas_edit` | 基于 `base_version_id` 追加新版本，可整体替换 `content` 或提交互不重叠的 `operations`。 |
| `canvas_suggest` | 针对精确选区创建行内建议；`selected_text` 与基础版本逐字节校验。 |

## 兼容性

工具名、参数、UTF-16 偏移语义、基础版本校验与错误码（`VERSION_CONFLICT`、`SELECTION_MISMATCH`、`INVALID_OPERATIONS` 等）保持与上游一致，因此已有的提示词与调用约定无需修改。

## 写入与审批

上游通过 `tools/pre-execute` 钩子为 `canvas_create`、`canvas_edit`、`canvas_suggest` 三个写入工具请求批准，因为画布数据归桌面产品所有。AGH 中画布存储归本插件，历史版本只读且每次写入都是追加新版本，因此：

- `canvas_inspect` 标记为只读（`isReadOnly: true`）、并发安全。
- `canvas_edit` 标记 `isDestructive: true`，写入前由宿主请求批准。
- `canvas_create` 与 `canvas_suggest` 只追加新记录、不覆盖既有版本内容，因此标记 `isDestructive: false` 但仍声明 `isReadOnly: false`，宿主仍按写操作对待。

## 自带技能

`skills/canvas-artifacts/SKILL.md` 说明"先检查、再编辑、建议只读"的工作流，安装后自动注册为 `canvas-artifacts` 技能。

## 许可证

BSD-3-Clause，见 `LICENSE`。
