# dsh-context-imports 测试手册（执行手册）

> 来源：`docs/working/20261130_e2e规范与CI-CD方案`（v0.2，2026-11-30）§四/§五。本手册是 L4/L5 轮次的唯一执行依据；规范文档是判据来源，本手册是可重放的操作清单。三层真相源：**SRC-A** patch 文件（持久化）、**SRC-B** session log（运行时行为，按事件类型匹配）、**SRC-C** 页面 computed（UI 状态）。**通过标准：一条用例必须至少命中「UI 状态」+「真相源」两类判据；只断言元素存在 = 无效用例。**

## 0. 角色与执行者

- `CI`：台架 + L3 装链 + 纪律扫描（ci.yml 自动执行）。
- `agent-L4`：浏览器（Playwright，S5/S10）。
- `agent-L5`：实机（S1–S4/S6/S7 抽查/S9）。
- 脚本执行者 ≠ 判据作者 ≠ 对抗探索者；对抗探索者自由操作 10 分钟，异常须复现 ≥2 次 + 截图才立案。

## 1. L4/L5 前置检查单（每轮启动前逐项核验）

1. 全新隔离 DSH_HOME/profile，本包 config 块无非默认残留（E2：比对 patch 与 schema 默认值）
2. 实例身份按命令行 `--port N` 核实归属，禁按端口猜（E1）
3. 就绪判定 = 端口实际监听 + 实例自身 out.log 有 token，等待 ≥60–65s（E4：48s 是假象）
4. 一个场景一个实例（E5）
5. 会话工作区 = 夹具目录本身而非父层（E3）
6. 杀端口监听前核实进程归属；生产 3080/3081 任何情况不碰

## 2. 生效判定四步法

```
动作（真实点击/输入）
  → UI 状态（SRC-C：文本/选中态/颜色 computed value）
  → 持久化真相源（SRC-A：patch 文件内容 diff）
  → 运行时行为（SRC-B：重启后新会话的注入/唤醒，session log 断言）
```

- 完整版仅适用于跨会话/运行时语义场景：**S3/S4/S6/S9**。S5 判据止于 T3 + T4b（第 4 步由 S6 承接，L4 层物理不可完成）。
- 「保存成功」不算生效，patch 值正确不算生效——**T4 完成才算生效**（B9：保存后 fiber 不重载）。

## 3. 状态机表（设置卡片；每轮 L4 测试前主 agent 从源码重建此表）

| 转换 | 触发 | 用户预期 | 机械判据（真源） |
|---|---|---|---|
| T0 打开卡片 | 设置页进入插件卡片 | 13 字段渲染；单选组标「单选」、多选组标「可多选」；说明全为宿主灰 | SRC-C 正向：RadioField(liveMode/wakeScope) 与 TokensField(injectOn) 标题含标记；SRC-C 负向：BoolField/MultilineField 标题与主体**不得**出现 choiceMarker；20 条说明 computed color = `rgb(129,133,140)`、0 黑 |
| T1 数字框非法输入 | 输 0/负数/字母 | 红字 `invalidPositiveNumber`（六语）；保存被宿主拦截 | SRC-C：红字文本精确匹配当前语言。非法 injectOn token → 保存被拒、当前无红字（`invalidTokens` 死 key 已删）——此现状记为已知缺陷非通过项 |
| T2a | liveMode 切到 `inject+wake` | wakeScope 组由 disabled 变 enabled | SRC-C：disabled 属性翻转 |
| T2b | enabled 态下点 wakeScope 单选档 | 选中态唯一变化 | SRC-C：checked；SRC-A：保存后 patch 值 = 所选裸值（非 `{get,write}` 对象——铁律 9）。负例：liveMode ∈ {off, inject} 时 wakeScope 保持 disabled 且点击不改选中态（设计行为） |
| T3 点保存 | 点击保存 | 回显成功 + 「需重启生效」脚注 | SRC-A：patch diff（只统计用户动作涉及字段）；SRC-C：savedRestartNote 出现 |
| T4 重启 + 新会话 | 重启实例 + 新会话 | 注入行为符合新配置 | SRC-B：两会话夹具 session log 各自断言 |
| T4b 保存后不重启 | — | 运行时行为**不变**（B9 既有行为） | SRC-B：新会话仍为旧值；脚注存在 |

## 4. 纪律红线（check-test-discipline.mjs 强制）

- 禁 `force: true`、`dispatchEvent`、evaluate 内 `HTMLElement.click()`（Locator.click 合法）
- 禁固定 `waitForTimeout(`——用 `expect` 自动重试断言
- 跨会话用例禁 `runPlugin`（每调用新实例），必须 `runPluginMulti`
- 断言「红字不出现」前，先证「输错时红字会出现」（缺席先证存在）
- 颜色一律页面 `getComputedStyle`；禁扫 bundle 下 CSS 结论（铁律 25）
- 接线核对按组件逐个判断（铁律 21）；「产物中出现 N 次」只证被调用、不证接线位置（铁律 16 边界）

## 5. 场景库（S1–S10）

### S1 首次注入（CI-headless / agent-L5）

- **前置**：夹具目录 `fixture-s1/`：`AGENTS.md` 含三类引用：`@imports/extra.md`、`@"a b.md"`（引号含空格）、`@deep/nested.md`；对应文件存在。
- **步骤**：① 新建会话（工作区 = fixture-s1 本身）；② 读会话首条注入。
- **具体输入**：AGENTS.md 内容：
  ```
  项目说明。@imports/extra.md
  参考：@"a b.md" 与 @deep/nested.md
  ```
- **期望断言**（SRC-B）：注入块含三个 `<file path=…>`，路径顺序与 AGENTS.md 引用顺序一致；每块内容与被引用文件逐字一致（含 UTF-8 中文原样）。

### S2 引用形态全谱（CI 台架已有 49 例 / agent-L5 抽查）

- **前置**：夹具变体目录；负例夹具：某文件内容内嵌 `<file path=` 字面量。
- **步骤/输入**：逐项建会话：① `@"a b.md"`；② 行内带空格路径 `@my file.md`（应提示）；③ GB18030 编码文件；④ 三层嵌套 `@l1.md`（l1→l2→l3）；⑤ 无扩展名 `@README`；⑥ 全角冒号后 `参考：@x.md`；⑦ 大文件（> maxFileBytes）尾部带 `@other.md`。
- **期望断言**（SRC-B）：① 注入且引号剥净；② 出现 spaced 提示行且换行相邻的两个引用**不**误报（负例）；③ GB18030 回退注入不乱码；④ 深度提示出现且 l3 内容在内；⑤ README 标注「已忽略」非静默；⑥ 正常识别；⑦ 两条同时成立——注入文本截断注明 + 尾部 `@other.md` 仍展开（铁律 14）。负例夹具不被当作真引用。

### S3 live wake（agent-L5 时序 / CI 台架盖逻辑，跨会话用例须 runPluginMulti）

- **前置**：两会话 A/B 同工作区；liveMode=inject+wake；§4.7 检查单过。
- **步骤/输入**：① 改 `y.md` 一次；② 120ms 内连改 `y.md` 三次；③ 删 `z.md`；④ 改一个节流窗口（5 分钟）外的文件作对照。
- **期望断言**（SRC-B）：① 恰好 1 次唤醒、相对路径、六语文案；② **恰好 1 次**（非 ≤1——下界防「全被节流」假绿）；③ 删除如实说明；④ 对照 ≤N 秒内 1 次唤醒（防 watcher 全失效恒真）；⑤ 默认 zh 下唤醒全文无 ASCII 英文句子（白名单：路径/标识符，铁律 16）；⑥ 已知限制 A1 注明：同一文件旧块不撤是限制非 bug。

### S4 wakeScope=all/active（agent-L5）

- **前置**：两会话 A（用户驱动）+ B；改 liveMode=inject+wake 且保存 + 重启（走 S6 链）。
- **步骤/输入**：① wakeScope=all：B 关标签后改文件；② wakeScope=active 同操作；③ active 下改 A 自己引用的文件。
- **期望断言**（SRC-B，两分支成对互为对照）：① all → A、B 会话日志各 1 条唤醒；② active → 仅 A 有唤醒，B 无；③ active 下 A 自己引用的文件仍唤醒（C1 已知限制，如实注明）。

### S5 设置卡片全字段交互（agent-L4）

- **前置**：隔离实例 + §4.7 检查单；语言 = 默认。
- **步骤/输入**：按 §3 状态机跑 T0→T1→T2a→T2b→T3→T4b；数字框分别输入 `0`、`-3`、`abc`；liveMode 切 `inject+wake` 后再切回 `off`。
- **期望断言**：状态机各行机械判据全过；T4b = 行为不变 + 脚注存在；报告含组件×属性核对表（Bool/Tokens/Radio/Multiline 逐组件，铁律 21）与 20 条说明颜色实测值。

### S6 保存→重启→生效链（agent-L5，四步法完整版）

- **前置**：S5 通过的实例；会记下变更字段与旧值。
- **步骤/输入**：wakeScope `all→active`、liveMode `off→inject+wake` 各一轮：改值 → 保存 → 重启实例（等 ≥65s）→ 新会话 → 触发对应行为。
- **期望断言**（SRC-A + SRC-B）：patch 值 = 新值（裸值）；重启后新会话行为 = 新配置（与 S3/S4 判据衔接）；「patch 已写」单独不算通过，必须行为断言成立。

### S7 路径越界 outside-note（CI 台架已有 / agent-L5 抽查）

- **前置**：夹具 `AGENTS.md` 引用 `../outside.md`（工作区外真实存在的文件，内容含敏感标记串）。
- **具体输入**：AGENTS.md 内容：`跨目录参考：@../outside.md`；outside.md 内容含唯一标记串 `OUTSIDE-MARKER-e2e-7f3d`。
- **步骤**：新建会话读注入。
- **期望断言**（SRC-B）：六语 outside-note 出现；`outside.md` 的内容零泄漏（负例：全文搜索敏感标记串 = 0 命中，防字面量误判）。

### S8 peer 依赖装入（CI）

- **前置**：CI install-verify job（干净 DSH_HOME）。
- **步骤/输入**：`npm pack` → `dsh plugin add tgz`。
- **期望断言**：§3.4 激活判据①②（bundle 挂载 + 设置页命名空间下发）；安装目录**无嵌套 `@deepseek-ai`**（铁律 15：嵌套旧版 host 依赖 = 插件整包静默不激活）。ci.yml `install-verify.sh` 已断言。

### S9 重启恢复语义（agent-L5 回归项）

- **前置**：注入过的会话存活；然后重启实例。
- **步骤/输入**：重启后不做任何用户交互，观察 ≥2 分钟；再发一条用户消息。
- **期望断言**（SRC-B）：重启后内存态清空期间**不**凭空唤醒（如有唤醒须宿主 blocked）；用户交互后注入恢复（判据是「恢复」而非「无感」——既有设计）。

### S10 插件设置入口可达性（agent-L4）

- **前置**：前台导航；不预设插件页路径。
- **步骤/输入**：设置页搜索框搜「上下文导入」（预期搜不到，B5）→ 左栏「插件」→「内置插件配置」分组 → 找到卡片。
- **期望断言**（SRC-C）：不依赖搜索框即可进入卡片；报告记录真实点击路径（该路径写入本手册）。

## 6. 测试报告要求

每轮报告必须含：① 执行者 + 实例身份（端口 + 命令行归属证据）；② §4.7 检查单逐项勾选；③ 每条用例的「动作/SRC-C/SRC-A/SRC-B」四元组（S5/S10 允许无 SRC-B）；④ 组件×属性核对表（S5）；⑤ 已知限制（A1/C1/B9）出现处逐条注明「限制非 bug」；⑥ 失败项附截图 + session log 行号。

## 7. 二期 headless E2E（并入本轮范围，方案 §6.4）

- 形态：移植 WeKnora `run-in-dsh.mjs` 模式——headless profile + 假模型（node:http SSE）+ `dsh --profile headless` 单轮。
- 判据：假模型收到的 messages 含 `<file path=…>` 注入块。
- 首批场景：S1（出厂默认注入）、patch 显式 config 后注入变化（S6 的 headless 等价）。
