# 更新日志

本文件记录 dsh-locus-bridge 的版本变更。版本号遵循 SemVer，条目按用户可见的变化归纳。

## [未发布]

#### 与 DSH 0.3 对齐

- **`engines.dsh` 上界放到 `<0.4.0-0`**：此前声明 `<0.3.0-0`，把 0.3 的预发布（`0.3.0-rc.1`
  等）全部挡在门外——DSH 用 `semver.satisfies(…, { includePrerelease: true })` 判定，所以上界
  必须写成下一个开发版号才容得下整条 0.3 线。下界仍是 `0.2.1-alpha.2`（本插件用到的最老接口）。
  在 0.3.0-rc.1 上实测：28 个工具照常注册、`unity_status` 正常返回、工具 schema 通过 0.3.0 的
  `dsh-tools` 校验（`scripts/validate-dsh-tools.mjs` 现在退出码 0）；工具/技能/侧栏插槽的接口
  没有变化。
- **校验脚本的样例参数跟上改名后的工具**：`unity_set_play_mode` / `unity_get_console_log` /
  `unity_capture_viewport` 三个新名字加上 `unity_hot_reload` / `unity_yaml_read` /
  `unity_yaml_search` / `unity_ref_search` / `unity_code_usages` 的必填参数，原先对不上，
  `npm run validate` 会以「sample args rejected」失败；现在全绿。
- **侧栏路由改用 Host 的准入结果（修掉 0.2.2-rc.2 起的静默 403）**：新版本删除了
  `connection.requestRejection`，改由 `webServer` 在 handler 之前完成准入并把已准入的 Peer 作为
  第三个参数传进来。旧代码读不到那个方法就返回「未拒绝」，于是**所有写请求（保存设置、资产写盘、
  安装包）都被自己的 fence 判成 403**。现在 `admitted(req, peer)` 以 Peer 为准；没有 Peer 的旧
  Host 才退回 `connection.requestRejection`；两者都没有时按「无法证明调用方是页面」拒绝（fail
  closed），而不是放行。路由同时显式声明 `auth: 'required'`（0.2.2-rc.2 起的默认值，写出来是为了
  让「页面专用」这件事看得见，旧 Host 会忽略该字段并走上面那条 fallback）。

#### 与 Locus 官方对齐

- **工具名对齐上游（BREAKING）**：`unity_play_mode` → `unity_set_play_mode`、`unity_console_log` →
  `unity_get_console_log`、`unity_capture` → `unity_capture_viewport`；`unity_test` 的发现与运行按上游
  拆成 `unity_test_list` / `unity_test_run`（`unity_test` 保留为合并实现，旧调用不会断）。
- **新增三个上游工具**：`unity_ref_search`（资产引用图，`references`/`dependencies` + 深度/类型过滤）、
  `unity_code_usages`（脚本/成员在场景、预制体与资产中的序列化引用）、`unity_dialog`（Windows sidecar
  列出并选择阻塞主线程的原生模态弹窗；非 Windows 或缺 .NET 时降级为 `available:false`）。
- **`unity_yaml_read` / `unity_yaml_search` 补齐上游参数**：`reader`（auto/default，本插件无 Skill 文本读取器，
  两者等价）、`max_array_items`（默认 4，旧名 `max_items` 保留）、`hierarchy_fields`（live 时经
  `property_tree_read` 取层级注解；disk 读取只报可序列化字段）；`unity_yaml_search` 接受上游 `path` 作为
  `scope` 的别名。
- **对话框 sidecar 增加 `reload_phase`**（上游 state probe T1）：`SuspendThread` + `GetThreadContext` 读主线程
  RIP，按模块枚举 + dbghelp 符号解析匹配 `MonoManager::*`，映射为
  unloading/creating_domain/loading_assemblies/finalizing/reloading；找不到 Unity PDB 时如实返回
  `in_engine` + note。`unity_status` 在 Windows 且 sidecar 可用时用它补 `domain.reloadSubPhase`。
- **`unity_asset_search` 恢复上游查询模型**：新增 `q` 谓词（`t:`/`n=`/`n^`/`n$`/`n:`/`under:`/`guid:`，
  空格 AND、`|` OR、引号与反斜杠转义）、`range` 分页（单页 ≤200 行，`0` 只计数）与 `fields` 投影，
  输出 `total:/showing:` 头与制表符行；旧 `type/name/under/guid/limit` 保留并翻译到同一查询。
- **`code_find_references` 的空结果指向 `unity_code_usages`**：它现在真的存在，不再只指向 YAML 搜索。
- **`unity_status` 增加融合语义状态**：`editorPhase` / `reloadPhase` / `editorMode` / `mainThreadState` /
  `domainPhase` / `canCallUnityApi` / `canModifyAssetsSafely` / `recommendedAction` 等，来自
  `dsh_health` + `get_reload_state` + `status` 的融合（`src/editor-state.js`），取代原先只有
  `responsive`/`diagnosis` 的两字段报告。
- **新增 Unity 类型索引**（`src/unity-type-index.js`）：按上游 `export_type_index` /
  `export_type_index_fingerprint` 的指纹做增量导出，缓存到 `Library/Locus/TypeIndex/unity-type-index-v2.json`
  （与上游同名同字段）。
- **修掉一批与上游不一致的细节**：`request_editor_status` 错误提示里的死名 `locus_play_mode`；
  `unity_recompile.timeout` 改为 `timeout_seconds` 并保留旧名别名；`unity_hot_reload.paths`、
  `unity_yaml_read.path` 改为必填；`unity_asset_search` 的 `type` 描述改用索引词表（`animatorController`）。
- **`code_diagnostics` 补上字符串引用校验**（对应官方 `scan_project_refs`）：标签、层、构建设置里的场景、
  Resources 路径、旧版 Input 轴这些「能编译、运行期才炸」的字符串，现在在诊断之后单列一段；
  file 作用域只看该文件，workspace 作用域与官方一致不做这项检查。
- **字符串引用段的上限与官方一致**：问题收集不再在 40 条处截断（那样会把 `N problems` 这个总数本身少报），
  改为收集全部、渲染时取前 50 行并注明 `showing first 50`，与官方 `push_project_refs_section` 相同。
- **`code_diagnostics` 的正文格式与官方一致**：摘要行改为官方措辞（`N diagnostics in <scope>: E errors,
  W warnings …`，截断提示并入摘要行），诊断按文件分组、每条为 `line:col severity code: message`，
  不再输出每行都带全路径的扁平列表。
- **歧义路径按官方规则拒绝**：Windows 上 `C:foo`（盘符相对）与 `\foo` / `/foo`（无盘符的 rooted 路径）
  不再依赖进程当前目录去猜，按官方 `resolve_workspace_path` 报
  `Ambiguous path '…': use a workspace-relative path or a fully absolute path`。
- **Resources 路径校验补齐大小写与近似建议**（对应官方 `scan_project_refs`）：索引改为小写键、保留磁盘原文；
  命中但大小写不同报 `case-mismatches "…" (breaks on case-sensitive platforms)`，`LoadAll("文件夹")`
  只要目录下有资源即通过，完全 miss 时给出 `(closest: "…")`，不再一律报 `has no asset`。
- **`code_diagnostics` 补上 `[SerializeReference]` 类型检查**（对应官方 `check_managed_reference_types`）：
  资产索引新增 `managed_refs` 表（schema v2，逐文档解析 `references: RefIds` 的 `class` / `ns` / `asm`），
  源文件扫描 C# 声明、按 asmdef / asmref 判定 assembly、认 `[MovedFrom]`。改类名没加 `[MovedFrom]`、
  类型挪到别的 assembly 这类只在运行期炸的引用会报成 `no such type in code` / `now compiles into …`，
  文案与官方一致；索引不存在时整段静默，不触发全量扫描。
- **`unity_recompile` 的收敛状态机逐条对齐上游 `unity_bridge/mod.rs`**：请求前先等已在进行的重载
  （`wait_for_existing_reload`）；接管（adopt）别人的编译只做一次，等它结束后再请求自己的编译，若仍是
  `recompile_in_progress` 直接失败而不是再三接管；`native_main_thread_unresponsive` 视为「请求没送达」，
  等编辑器循环恢复后重发；`not_needed` 后按 `get_reload_state` 连续两次空闲读数结算（最多 120 秒），
  若 `converged_serial` 前进则把结果升级为 `ok`（等价 `follow_up_compile_converged`）；
  编译寄存器明确回答「没有开始编译」时直接失败。
- **重编译的两个预算与上游一致**：总上限恢复为 300 秒（`RECOMPILE_TOTAL_TIMEOUT`，`timeout` 参数可调
  30–3600 秒），另有 180 秒的主线程无响应预算（`RECOMPILE_UNRESPONSIVE_BUDGET`）——编译、导入、初始化
  期间继续等，只有主线程连续 3 分钟无响应才失败，失败信息附 `dsh_health` 诊断。

#### 修复

- **常驻编译服务不再吊住宿主进程**：`dotnet` 子进程连同它的三个管道会占住 Node 的事件循环，池里
  留着一个空闲的编译服务就足以让 `node --test` 或一次性 CLI 调用退不出去（表现为跑完最后一个用例
  后卡满超时，再报 `Promise resolution is still pending`）。现在空闲时 `unref()`、有请求在途时
  `ref()`，退出时统一杀掉子进程，不留孤儿 `dotnet`。
- **`unity_asset undo` 在 Force Binary 项目里不再无法回退**：`apply` 前把原始字节备份到
  `Library/Locus/AssetUndo/`；当资产被 Unity 按项目设置重写成二进制、字段级 undo 不可用时，
  按整文件快照恢复并重新导入（文案明确这是整文件恢复，不是字段级逆操作）。
- **`unity_offline_docs` 导入不再因页面名含 `<` / `>` 等 Windows 非法字符失败**：文件系统名与
  索引里的路径统一 sanitize，`..` 穿越检查仍在 sanitize 之前执行。
- **`unity_yaml_search` 报告跳过的文件数**：二进制或不可读文件不再被静默算作 0 匹配，结果附
  `skipped` 与一句说明。
- **`unity_code_usages` 在 Force Binary 项目里给出明确提示**：无文本 YAML 引用且
  `serializationMode: 2` 时，空结果会说明"场景/预制体是二进制，文本扫描看不到挂载点"。
- **文档与实现对齐**：`unity_run_states` 的上下文成员统一写成 `ctx.` 前缀（`ctx.StateName` /
  `ctx.TotalFrames` 等）；`unity_scene set` 明确没有顶层 `value`、属性路径用 Inspector 显示名；
  `unity_asset apply` 的 `property_path` 明确需要 RFC6901 且带根类型（`/MonoBehaviour/m_Name`）。
- **`unity_dialog` 的 pid 回退**：`dsh_health` 未给出 pid 时改用 `status` 响应的 `processId`，
  不再要求调用方手填。
- **`code_diagnostics` 的 workspace 诊断超时从 180 秒放宽到 600 秒**：大项目 warning 级全量诊断
  在 180 秒时仍可能在分析；超时信息会建议改用 `scope: "file"`。
- **legacy csproj 不再被误判为未 restore**：没有 Sdk、`BaseIntermediateOutputPath`、`PackageReference`
  或 `packages.config` 的旧式工程本就不会生成 `project.assets.json`，现在不再把它的缺失当成
  `restored: false`，避免每条干净诊断都附带 “run dotnet restore” 的假警告，也不再为它白跑一次 restore。
- **restore 默认 `-m:1`**：限制 MSBuild 只起一个节点，防止受限环境按核数起满节点后卡到超时；
  已用本机 .NET SDK 实测 `dotnet restore -m:1` 正常。路径参数保持数组传递，含空格路径由 Node 自动加引号，
  此前 MSB1008 的根因是一次传多个 csproj，与空格无关。
- **`code_diagnostics` 两个作用域都不可用**：file 作用域调用了没导入的 `formatProjectRefsSection`，
  任何文件查询都在拼结果时抛 `ReferenceError`；workspace 作用域把 `member` 送成 `null`，而输出 schema
  声明它是 string，注册表在答案到达模型之前就以 `invalid output` 拒收。现在 file 作用域照常附上字符串引用段，
  workspace 作用域直接省略 `member`（该作用域没有单个文件可谈编译集归属）。
- **`file_path` 重复工程目录时只报「找不到文件」**：`project_path` 已经是工程根，而 `file_path` 又带上工程目录名
  （`Tower of Babel/Assets/...`）会拼成双份路径。丢掉这一段就能读到时，错误信息现在直接给出应传的
  `Assets/...` 相对路径，而不是让人对着双份路径猜。
- **下载卡死**：原来是一个 20 分钟的整体墙钟计时器，慢而稳的链路会被误杀，卡住的连接反而要等满 20 分钟。
  现在改成两条时钟——30 秒没有任何数据块即判失败，另有 60 分钟总上限兜住「一点点往外挤」的服务器。
  官方的 `download_to_file` **完全没有超时**（靠状态栏进度让卡顿可见），工具调用没有这个通道，所以保留超时但不照搬。
- **下载与解压的内存峰值**：下载不再把整个包堆在数组里，`.part` 边下边写；`.tar.gz` 解压不再
  `readFileSync` + `gunzipSync` 各持一份完整副本，改为流式解出临时 tar 再逐条写；ZIP 逐条从文件读。
  首次安装时不再出现几百 MB 的瞬时占用。
- **首次安装的进度可见**：对齐官方状态栏的 `downloading server 37%`。首次查询若下过东西，
  结果末尾追加一行 `(First run in this profile: downloaded 37% (22.1 MB of 60.0 MB) of C# analysis assets.)`，
  不再只是一段长时间空白。
- **两个工程同时首次使用时互相删目录**：每个组件下载前都会删掉目标目录，跨进程/跨工程并发时会把对方的
  半成品删掉。现在按「资产根 + RID」串行化安装（对应官方全局 `INSTALL_LOCK`）。

## [1.1.0] - 2026-11-16

本版把插件的能力面推到与 Locus 官方接近的位置：热补丁从「只分类」变成真正编译并挂进运行中的编辑器，
新增常驻编译服务、持久化资产库、YAML 实时值、离线文档与协作锁，原生侧补上状态探针与卡死诊断。
同时删掉官方没有的 `code_analysis` 工具，`code_*` 恢复为与官方一致的五个查询工具。

工具面从 17 个增加到 23 个（18 个 `unity_*` + 5 个 `code_*`）。

#### 新增工具

- **`unity_hot_reload`**：用编译服务做签名级 diff（`analyze/hotDiff`），生成补丁程序集（`compile/hotPatch`），
  再交给编辑器 detour 应用——`applied` / `detourEngine` / `patches` 说明真正挂上了什么，`dry_run` 只分类。
  分类规则与上游一致：只有方法体、构造函数体、访问器体或字段初始化器变了才算 hot；改签名、加减成员、
  改基类一律 cold，因为错误的 hot 比要求重新编译更糟。
- **`unity_recompile` 新增 `mode`**（`auto` / `compile` / `scripts`，默认 `compile`）：`auto` 先分类再决定，
  能热补丁就报 `hot`；`scripts` 走 `request_script_reload` 的快速重载，并明确说明它不代表收敛。
- **`unity_asset_search`**：全工程资产索引（GUID、类型、路径），编辑器关着也能答，并报告缺 `.meta` 与重复 GUID。
  索引落在 `Library/Locus/asset-index.db`（`node:sqlite`，WAL）：重扫只 stat 变化的文件，可跨会话复用。
- **`unity_yaml_read` / `unity_yaml_search`**：直接读/搜 Unity YAML（`.unity` / `.prefab` / `.asset`），
  scope 与 match_fields 可收窄，不需要打开场景；带 object 选择器时读编辑器内存里的未保存修改。
- **`unity_lock` / `unity_release`**：跨会话的协作锁，带持有者与等待/试拿两种语义，
  持有进程已消失时自动视为过期而不是永久卡住。
- **`unity_offline_docs`**：导入 Unity 官方离线文档（中文/英文，版本按工程当前编辑器版本解析），
  导入后可关键词检索、读页、删除；导入过程报告进度并可取消。同时注册 `unity-offline-docs` 技能。

#### 变化的工具

- **`unity_status`**：新增编辑器发行版（Unity / 团结引擎 Tuanjie，读 `ProjectVersion.txt`，编辑器没开也能答）、
  响应性（`responsive` / `diagnosis`，来自原生状态探针），输出新增 `flavor` / `version` / `diagnosis`。
  旧 broker 缺这项能力时降级为「无结论」，不会让状态查询失败。
- **`unity_console_log`**：新增 `source`（`console` / `editorLog`）。编辑器连不上时也能读 `Editor.log`
  尾部，并区分「这个工程的日志」与「别的工程的日志」。
- **`unity_asset_graph`**：`references` / `usages` 不再强制要求先打开场景——有工程索引时走索引并标
  `source: "project"`，降级到已打开场景时标 `source: "open-scene"`。
- **`unity_execute`**：失败路径在开启编译服务时追加编辑器外的编译检查（`Compile check (off-editor …)`），
  直接回答「是不是我的代码编不过」。

#### 与 Locus 官方对齐

- **编辑器侧只用 payload 已有的消息**：热补丁的 apply / 摘除 / 自检直接发 payload 自带的
  `hot_patch_loaded` / `hot_patch_dispose` / `hot_reload_probe`，与 Locus 桌面端走同一条路；
  整批补丁原子生效（任一处失败即回滚），`domain_generation` 取自 `get_reload_state`，旧域编译的补丁
  被 payload 直接拒绝；detour 账本在插件进程中按 payload 的 `MethodKey` / `DetourKey` 规则维护。
  实时值走 payload 自带的 `read_yaml`，文本原样透传。**插件不含任何 Unity 侧 C# 代码**，
  工程里只需要 `com.farlocus.locus` 一个包。
- **prefab 覆盖读磁盘**：按官方 `unity_yaml_read` 的 `detail: "prefab_overrides"` 语义解析
  `m_Modifications` 与嵌套 PrefabInstance，读法就是 `unity_yaml_read`。
- **编辑器健康只看原生证据**：`dsh_health` 由原生 broker 自己应答（主线程卡死时 managed 侧正是答不了的那个），
  CPU、心跳、存活与主线程栈两档探针；官方的挂起诊断同样只看原生栈与 CPU。「编辑器是否在编译」由
  broker 在编译期拒绝 managed 请求体现（`managed_not_ready` / `managed_reloading`）。
- **`code_*` 收拢为官方的五个查询工具**：`code_symbol_search`、`code_goto_definition`、
  `code_find_references`、`code_hover`、`code_diagnostics`；语言服务器的 Roslyn 组件与 .NET 运行时
  在第一次查询时自动下载并在插件目录复用（对应桌面端 `assets::ensure_assets`），机器上已有 .NET 10
  时不额外下运行时。
- **工具权限契约**：`unity_execute` 的 `readonly` 为必填（官方 schema 即如此），只读调用跳过编辑会话，
  写操作必须显式声明 `readonly: false`；参数根一律闭合（`additionalProperties: false`），拼错参数是参数错误
  而不是被静默丢弃；`unity_asset` 的 `apply` / `undo` 与 `unity_scene` 的 `set` / `batch` / `undo`
  都要求 `request_editor_status` 并与实时状态比对；`unity_execute` / `unity_run_states` 的
  `enable_non_public_access` 如实反映能力边界（`unity_run_states` 只接受 `false`）。
- **`unity_lock` 契约与官方一致**：`reason` 在 acquire 时必填，`timeout_seconds` 只接受 1..900（越界报错），
  acquire 结果带回锁文件路径（`Library/Locus/session-lock.json`）。

#### 新增能力与基础设施

- **常驻编译服务**：`pinSidecar` / `unpinSidecar` / `readResidency`。常驻是**租约**（默认 8 小时，
  `Library/Locus/compile-sidecar.json` 记录 pid 与心跳），不是永不退出：插件进程被换掉时没人续租，
  进程自己退出，不会留下孤儿。编译服务是独立 Roslyn 进程（.NET 10 CoreCLR），每工作区一个、空闲 600 秒回收、
  上限 8 个，缺 .NET 时**如实报不可用**并回退编辑器路径，绝不静默下载 SDK。源码在 `tools/dsh-finish/Compiler/`，
  用 `npm run build:compiler` 构建，新增 `compile/params`、`analyze/hotDiff`、`compile/hotPatch` 三个 RPC。
- **原生状态探针 / 卡死诊断 / 后台钩子**（`native/locus_unix_native/`）：卡死时抓主线程栈并给「Stuck at」结论，
  抓不到就明说抓不到；`dsh_set_background_hook` 在 Windows 走 dbghelp 符号，Unix 走「导出符号 → 模式扫描」
  两条路径，且**只在唯一命中且符号名相邻时**才打补丁，否则如实报 `unsupported` 并给原因。
- **团结引擎识别**：`ProjectVersion.txt` 与编辑器窗口标题两路识别，`unity_status` 报告发行版。
- **设置页**：新增编译服务、后台调度钩子、离线文档三个开关，默认值与 Locus 一致（开启）；
  settings 文档升到 v2，v1 会被自动迁移。后台加速开关由 `unity_status` 幂等同步到 broker，
  非 Windows 仍如实报不支持。

#### 修复

- **`unity_offline_docs` 在 DSH 里不可能成功**：导入器要求注入 `fetch`，工具却从未传入，任何运行时都报
  `no fetch implementation available`。现在显式使用 `globalThis.fetch`。
- **取消后状态永远停在 importing**：取消文件在场时 `docsImportState` 仍报「在跑」，界面会卡在一根不动的
  进度条上。现在取消文件在场即 `running: false`。
- **每个文档页标题重复两遍**：正文自带的 `<h1>` 与写入时的 `# title` 叠在一起，26660 个页面全部如此。
- **`unity_execute` 的 `enable_non_public_access` 曾让每个片段都编不过**：桥会在片段前插
  `using __LocusNonPublicAccess.<程序集>;`，而没有任何 Unity 程序集定义这个命名空间，开着默认设置时一律
  `CS0246`。上游这项能力由编译服务用 `IgnoresAccessChecksTo` 实现，桥用编辑器自带 Roslyn 做不到；
  现在片段按原样发送，并在结果后附一句明确的能力限制（私有成员请用反射）。
- **`unity_hot_reload` 对 Allman 风格的方法体漏判**：分类器逐行扫描时要求开括号与签名同行，
  工程里最常见的「签名一行、`{` 下一行」写法因此得到空方法表，还会输出
  `nothing to classify: no edited scripts were given`。现在等待下一行的 `{` 作为方法体起点，
  应答新增逐文件结论 `files[]`（`state` / `reason` / `method_count`）。
- **补丁程序集三处不匹配**：方法表是 camelCase 而编辑器 DTO 是 snake_case、补丁类型在
  `Locus.DshHotPatch` 命名空间下而查找时没有前缀、补丁类名被截短成类型短名——现在三者一致。
- **空补丁**：`ProjectFacts` 用类型短名造方法键、`PatchCompiler` 用全名比对，现在统一。
- **引擎引用缺失**：工程 `Library/ScriptAssemblies` 里没有引擎模块时补丁编译找不到 `System.Object` 与
  `UnityEngine`；现在按 `ProjectVersion.txt` 去编辑器安装目录补齐。
- **`node:sqlite` 在 ESM 下不可用**：`require` 未定义被静默吞掉，索引一直悄悄降级；改为 `installBuiltinLoader`。
- **资产库 schema 不重建、`type` 为 undefined 时写库报错**：`user_version = 0` 的旧库现在会丢弃重建；
  `node:sqlite` 不接受 undefined 绑定导致的整批写入失败已修。
- **`unity_yaml_read` 对二进制资产的说法**：AssetBundle 序列化的场景/预制体不是文本 YAML，
  提示语现在说明「这个资产不是文本 YAML」，而不是误导性的「文件没有 --- 头」。
- **`unity_yaml_search`**：`scanned` 曾恒为 0；`match_fields` 的描述曾与实现不符（示例给的是字段名，
  实现只接受 `path` / `field_name` / `field_value` / `type` / `all`）；`source:"live"` 无 `scope` 时曾崩溃。
- **`unity_asset_search` 的非法 `guid` 曾被静默忽略**：`guid:"ZZZ"` 会返回全库资产；现在明确报错，
  `limit` 也改为越界报错而不是悄悄夹紧。
- **`unity_yaml_read` 对不存在的路径曾先报「文件不存在」**：空内容与「文件不存在」现在可区分。

### 兼容性与分发（1.1.0）

- 运行环境：Node >= 22.12，`@deepseek-ai/dsh` `>=0.2.1-alpha.2 <0.3.0-0`，Unity 2021.3+（团结引擎同样识别）。
- `payload/locus_unity/` 是上游 `com.farlocus.locus` 0.1.0 的逐字副本（来自 Locus 0.9.3），未作任何修改；
  `npm run check:payload` 校验漂移。插件整体声明它对应的 payload 版本，不一致时 `unity_status` 给出警告。
- **可选 .NET 10 编译服务**：未构建或没有 .NET 时全部工具照常走 Unity 自带 Roslyn，
  只是少了编辑器外编译检查、常驻租约与签名级热补丁 diff。
- **C# 语义分析用到的组件在第一次查询时自动下载**（约 90 MB），机器上没有 .NET 10 运行时才会额外下运行时。
- 发布 ZIP 包含 Unity payload 与安装脚本；npm tarball 仍不含 `payload/`。

### 验证（1.1.0）

- `node --test --test-concurrency=1 "test/*.test.js"`：**704 通过 / 0 失败**。
- `dump-tools`：23 个工具的 schema 全部符合 DSH 子集；`typecheck`：120 个模块的 import / 调用点一致；
  客户端与 three.js 查看器 bundle 均是最新。
- 真机（Unity 2022.3.62f3）：热补丁全链路（diff → 编译 → `applied: 1`，`detourEngine: "detour"` →
  `disposed: 1`）；离线文档完整导入（26660 页）、检索、读页、删除；YAML 实时读（二进制场景）、
  资产检索（7515 文件）、`unity_status` / `unity_recompile` 一次生命周期内全部通过。
- 原生 broker 的改动（去掉阶段快照，`dsh_health` 只剩 CPU 与存活两档）在开发机上**未做编译验证**
  （cargo 缓存只读），请在 Linux / macOS 上用 `npm run build:native && npm run test:native` 复核。

### 升级说明（1.1.0）

- 工具数从 17 增至 23（18 个 `unity_*` + 5 个 `code_*`）。若在 1.0.0 下依赖过 `unity_execute` 的私有成员访问：
  该能力从未真正生效，升级后会在结果里明确说明限制，请改用反射访问非公开成员。
- **`unity_status` / `dsh_health` 不再有 `phase`**：编辑器阶段不在 payload 能看见的接口里，官方也不用阶段；
  「是不是在编译」看 managed 请求被拒绝（`managed_not_ready`）。依赖 `tiers.t1` 的调用方请改看 `t2` / `t3`。
- **`unity_prefab_overrides` 工具删除**：用 `unity_yaml_read` 读实例的 `m_Modifications`。
- **`code_analysis` 工具删除**：分析组件在第一次查询时自动下载；要关闭整个功能面用设置页的
  「C# 分析」开关（或部署级 `DSH_LOCUS_CSHARP=0`）。
- **不需要在工程里安装额外的 Unity 包**：`Packages/` 下只需 `com.farlocus.locus`。
- 设置页新增三个开关（编译服务、后台钩子、离线文档），默认开启，与 Locus 一致。

## [1.0.0] - 2026-11-14

首个稳定版本。DSH 作为 Locus 客户端，通过 Locus 原生 broker 操作 Unity 编辑器：Windows 使用命名管道，
Linux / macOS 使用 Unix domain socket。

### 亮点

- **11 个 `unity_*` 工具**：状态与诊断、主线程 C# 执行、逐帧状态机、Play 模式、Console、编译与域重载、
  测试、资产编辑、引用图、截图、场景结构化编辑。
- **6 个 `code_*` C# 语义工具**：基于 Roslyn 语言服务器，支持跨文件/跨 asmdef 的符号、定义、引用、
  Hover 与诊断；Unity 关着也能用。
- **右侧栏 Unity 资产预览与编辑**：支持 prefab / asset / mat / anim / controller，包含属性树编辑、
  revision 守卫、undo、缩略图、轨道预览和 three.js 模型查看器。
- **设置页**：选择 DSH 工作区与 Unity 工程，独立开关 Unity 操纵、C# 分析、文件预览三个功能面，
  以及五个领域技能；改动立即生效，无需重启。
- **官方行为对齐**：新增 `unity_run_states` 逐帧状态机，并为 `unity_execute` / `unity_test action:"run"`
  接入与 Locus 一致的 `sync` / `async` / `notify` 后台执行语义。

### 新增

#### Unity 工具链

- `unity_status`：连接检查、编辑器状态、打开的场景、capabilities 与域重载状态；连不上时自动诊断，
  缺少 Locus 包时给出安装命令。
- `unity_execute`：在 Unity 主线程编译并执行 C# 方法体，支持 `print` / `printJson` / `ctx.Progress` /
  `ctx.WaitFrame(s)` / `ctx.WaitSeconds`；带 edit session、取消与主线程阻塞提示。
- `unity_run_states`：用 C# 状态机跨帧驱动 Unity（`start` / `update` / `end`），长观察没有 30 秒空闲
  看门狗；输出 ≤100k token 内联，100k–1M 落盘 `Library/Locus/RunStates`，更大报错。
- `unity_play_mode`：切换到 Play / Edit 模式并等待生效。
- `unity_console_log`：读取 Unity Console，按级别合并去重。
- `unity_recompile`：编译 + 域重载 + 跨断线等待收敛；`editor_status` 必填且须与实况一致；
  `sync: none/targeted/full` 控制资产导入范围。
- `unity_test`：发现并运行 Unity Test Framework 测试，返回通过/失败/跳过计数与失败堆栈；
  支持取消后的终态收尾。
- `unity_asset`：资产序列化读取；带 revision 守卫的原子编辑（`set` 与数组操作）；undo；磁盘 reload。
- `unity_asset_graph`：`references` / `dependencies` / `usages`，按 `.meta` 的 GUID 比对 Unity 序列化字段。
- `unity_capture`：截取 Game / Scene / 编辑器窗口，PNG 通过附件服务直接随结果返回 `ImageBlock`；
  提交前检查模型是否具备图片能力。
- `unity_scene`：场景对象按名称检索、按组件类型查找、属性树读取、原子 `set`、单事务 `batch` 与 `undo`。

#### 后台执行

- `unity_execute` 与 `unity_test`（仅 `action:"run"`）接受宿主注入的 `async` 参数：
  - `sync`（默认）等待结果；
  - `async` 立即返回 job id，不发送完成通知，用 `job_output` 读取；
  - `notify` 立即返回，并在完成时自动投递结果。
- job 由 DSH 的 jobs 服务管理，可用 `job_kill` 取消，生命周期限于当前 Session；未加载
  `dsh-tool-jobs` 时给出明确错误并保留 `sync` 可用。
- `unity_run_states` 保持同步，与官方行为一致。

#### C# 语义分析

- 新增 `code_symbol_search`、`code_goto_definition`、`code_find_references`、`code_hover`、
  `code_diagnostics` 五个工具。
- 第一次查询自动下载 Roslyn 服务器与 .NET 运行时（约 90 MB），之后复用。
- 支持生成/还原创 `.sln` / `.csproj`，运行 Roslyn 与 Unity 分析器，不触发 Unity 编译。
- 可用设置页关闭，或用部署级开关 `DSH_LOCUS_CSHARP=0` 整组关闭。

#### 右侧栏资产工作台

- 在 Web GUI 右栏打开 `.prefab` / `.asset` / `.mat` / `.anim` / `.controller`，读取属性树并编辑字段。
- 编辑是内存改动，显式 Save 才落盘，Revert 恢复本次打开后的改动；带 revision 守卫与 undo。
- prefab 支持可旋转的轨道预览，拖动时按 90 ms 下限连续渲染，松手补最后一帧；帧缓存写入
  `Library/Locus/asset-preview-cache/`，按源文件 mtime 失效。
- `.fbx` / `.glb` 由浏览器内 three.js 查看器直接解析，支持动画、线框、Clay、网格与统计；
  其他模型格式走 Unity `PreviewRenderUtility`。
- `.unity` 场景只读；越界路径、继承自 prefab 的字段等会被明确拒绝。

#### 设置与领域技能

- 设置页新增 **Unity 桥接** 分组：工作区选择、Unity 工程选择、Locus 插件状态胶囊与安装按钮。
- 三个功能面开关立即生效：Unity 操纵、C# 分析、文件预览。
- 内置五个 Unity 领域技能：`debugger`、`profiler`、`graphics-debugger`、`ui-toolkit`、`view`；
  按技能独立开关，技能随插件版本走，不往工作区写副本。
- 带 C# 的两个技能在首次 `unity_execute` 时自动编译激活，之后可直接 `using Locus.Skills;`。

#### 分发与安装

- 根 `package.json` 声明 `dsh.bundle`，`dsh plugin add github:Kide-Lee/dsh-locus-bridge` 安装后即启用。
- 仓库随附 Locus Unity 包与 Windows 原生 broker；Linux / macOS 使用本仓库移植的 broker。
- npm tarball 不包含 Unity payload；发布 ZIP 额外包含完整的 `payload/locus_unity/` 与 `scripts/install-unity-package.mjs`，可直接给 Unity 工程安装。
- 发布前由 `scripts/pack-release.mjs` 检查：vendored Locus 与上游最新 release 不一致时停止打包；最新 DSH 与 `engines.dsh` 不兼容时警告但继续。
- `unity_status` 能诊断工程缺少插件、插件不完整、编辑器已打开工程等情况，并给出对应安装/处理建议。
- 新增插件图标、中文/英文 README、GPL-3.0-or-later 许可与 `NOTICE` 归属说明。

### 修复

- 修复 Win32 命名管道改用事件式 `net` 连接后仍然连不上的问题。
- 修复注册前未编译 `parameters`、导致模型侧参数恒为空的问题。
- 修复域重载窗口内全盘工具失败，并按上游补齐重连与超时参数。
- 修复 `unity_recompile` 的 `editor_status` 必填性与枚举范围。
- 修复 `unity_scene` 写入标量时多套一层 JSON、以及 `batch` / `find` 片段的两处 C# 编译错误。
- 修复 `unity_asset_graph` 按名字搜索序列化字段的问题，改为按 `.meta` GUID 匹配。
- 修复多工程工作区右栏按资产路径定位工程的问题，并补齐面板中英文文案。
- 修复侧栏标签页被通用文件编辑器抢占的问题。

### 兼容性

- Node.js `>=22.12`。
- DSH `>=0.2.1-alpha.2 <0.3.0-0`。
- 面向 Unity 2022.3，随包提供对应 Locus payload。
- `unity_test` 需要项目安装 `com.unity.test-framework >= 1.4.0`。
- C# 语义分析是可选功能，首次安装约 90 MB；没有 .NET 10 运行时时会额外下载运行时。
- npm 包包含插件源码、客户端 bundle 与 Linux / macOS broker 源码；发布 ZIP 额外包含 Unity payload 与安装脚本，npm tarball 仍不包含 payload。

### 验证

- `node --test --test-concurrency=1 "test/*.test.js"`：411 个测试通过，0 失败。
- `dump-tools`：全部工具定义符合 DSH schema 子集。
- `typecheck`：88 个模块的 import / 调用点一致。
- `validate-dsh-tools`：通过真实 DSH `defineTool` 与注册后的 JSON Schema 校验。
- 客户端与 three.js 模型查看器 bundle 均为最新。

### 升级说明

- 这是首个稳定版本；若此前从源码或 `0.1.0` 安装，直接替换插件并重启 DSH 即可，包名、工具名与
  配置路径不变，无需迁移。
- 若之前手工安装过 Unity 包，可继续使用；新版本会通过 `unity_status` 的诊断结果提示是否需要重装。
