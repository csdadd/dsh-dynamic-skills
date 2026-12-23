# 动态技能

[English](README.md) | 中文 · [GitHub](https://github.com/csdadd/dsh-dynamic-skills)

Dynamic skills 让 `SKILL.md` 可以包含与本机相关的值，而不必把工具链或路径打包进技能包。会话开始时，插件会发现带模板的技能、为技能目录渲染其描述；加载技能时按当前会话工作区渲染完整正文。取值来自本机工具发现、会话工作区、环境变量、显式绑定以及可选的探测命令。

本插件是 DSH bundle `dsh-dynamic-skills`：Host 半边（技能提供方、扫描器、设置 RPC）与 Web Client 半边（**动态技能**设置页）。

## 工作原理

- 当技能的 `description`、`whenToUse` 或正文含有模板表达式（例如 `{{tool:python}}`）时，该技能是**动态技能**；静态技能不受影响。
- `dsh-dynamic-skills` 为 Host 全局层以及每个活动 Agent 自身的上下文注册名为 `dynamic-skills` 的技能提供方。Agent preset 会在更近的 preset 层挂载 DSH 文件系统技能提供方，因此仅注册全局提供方会因层优先级（而非 rank）被遮蔽；按 Agent 注册的提供方位于 preset 层之上，并随该 Agent 销毁（以及插件卸载）而释放。动态候选因此能胜过文件系统提供方的原始副本；静态技能仍由 DSH 文件系统技能提供方提供。
- 发现发生在 DSH 构建会话技能目录时（会话首个模型步骤）。`description` 与 `whenToUse` 中的占位符此时渲染；正文中的占位符在每次加载技能时按当前会话工作区渲染。
- 技能根目录与 DSH 本地提供方一致：`<project>/.dsh/skills`（rank 100，project root 为最近含 `.git` 的祖先，否则 cwd）、`<project>/.agents/skills`、`customSkillDirs`、`<dshHome>/skills`、`<agentsHome>/skills`。插件为动态技能分配 90/190/290/390/490 的 rank，使同一来源下渲染副本胜出。动态技能只在本地输出；非本地执行主机的查询交给支持主机感知的提供方。
- 插件会监视已发现的技能根目录与 bundle 目录；DSH 自带的文件系统提供方也会监视默认根目录，因此通常无需重载即可刷新目录。若某些变更未被监视器捕获，可在设置页点击**刷新技能**。
- 绑定与扫描设置是实时生效的：在设置中修改后，提供方会在下一个模型步骤更新并追加替换后的技能目录，无需重启插件。

插件重载时会重新注册全局与按 Agent 的提供方；volatile 配置编辑会使所有注册失效。如果文件系统提供方与其中之一位于同一层，DSH 可能会为动态技能记录 `skill "<name>" from project-dsh ignored because a higher-priority skill already exists`；这表示该层内原始文件系统候选被渲染副本击败，属于预期行为。

## 快速开始

1. **安装** bundle。任选一种方式（把 `desktop` 换成实际的 DSH profile 名）：

   - **GitHub Release tarball**（推荐，无需构建）：

     ```sh
     dsh plugin --profile desktop add https://github.com/csdadd/dsh-dynamic-skills/releases/download/v1.0.0/dsh-dynamic-skills-1.0.0.tgz
     ```

   - **从源码安装：**

     ```sh
     git clone https://github.com/csdadd/dsh-dynamic-skills.git
     dsh plugin --profile desktop add ./dsh-dynamic-skills
     ```

   插件直接发布纯 ESM JavaScript，无需构建步骤。如果是在应用运行时通过 CLI 安装，请重启 DSH。从 git checkout 进行本地开发时，可用 `dsh plugin --profile <名称> add .` 链接当前目录。npm 包暂未发布，目前请使用 Release tarball 或源码安装。
2. 在被扫描的根目录下添加带占位符的技能，例如 `.dsh/skills/my-skill/SKILL.md`。完整示例见 `examples/dynamic-demo/SKILL.md`；复制到工作区的 `.dsh/skills/dynamic-demo/SKILL.md` 即可在会话中试用。
3. 打开**设置 → 动态技能**（在「插件」中本插件页面也可访问），查看自动扫描结果、添加绑定并保存。
4. 新建会话（或在当前会话等待下一个模型步骤），用 `skill` 或 `/dynamic-demo` 调用技能；渲染后的内容会显示真实本机路径，而不是 `{{...}}`。

## 模板语法

占位符为 `{{ 表达式 }}`（花括号内空格可选）。第一个 `|` 之后是字面量回退值：`{{env:TOOLCHAIN|C:\Tools\default}}`。回退值不会再次解析。需要字面量 `{{` 时写作 `\{{`。

### 内置表达式

| 表达式 | 取值 |
|---|---|
| `{{workspace}}` / `{{cwd}}` | 当前会话工作区（绝对路径） |
| `{{project}}` | 最近含 `.git` 的祖先目录，否则为工作区 |
| `{{skillDir}}` | 技能目录（bundle 目录；平铺 `<name>.md` 时为其根目录） |
| `{{skillName}}`、`{{skillPath}}` | 技能名 / 指令文件路径 |
| `{{home}}` | 用户主目录 |
| `{{dshHome}}` | `$DSH_HOME` 或 `~/.dsh` |
| `{{platform}}` | `win32`、`darwin`、`linux` 等 |
| `{{os}}` | `Windows`、`macOS` 或 `Linux` |
| `{{arch}}` | `x64`、`arm64` 等 |
| `{{hostname}}`、`{{user}}`、`{{timestamp}}` | 主机名、系统用户名、epoch 毫秒 |
| `{{date}}`、`{{time}}`、`{{datetime}}` | 本地日期 / 时间 / 日期时间 |

### 工具、路径、环境变量与探测表达式

| 表达式 | 解析规则 |
|---|---|
| `{{tool:python}}` | 优先取名为 `python`、类型为 `tool` 的绑定；否则在 `PATH` 上查找，再在 `scanRoots` 下查找。返回绝对路径。 |
| `{{path:toolchain}}` | 优先取 `toolchain` 的 `path` 绑定；否则把 `toolchain` 本身展开为路径；再否则在 `scanRoots` 下寻找同名文件/目录。 |
| `{{env:DSH_PROFILE}}` | 优先取 `env` 绑定，否则读取 Host 进程环境变量；未设置或为空视为未解析。 |
| `{{var:name}}` | 名为 `name` 的显式绑定，按类型求值；不做自动解析。 |
| `{{probe:git-head}}` | 类型为 `probe` 的显式绑定；在工作区执行其命令与参数；不做自动解析。 |
| `{{python}}` | 先查内置表达式，再查任意同名绑定，最后按工具自动解析。 |

无法解析时优先使用回退值；没有回退值时由 `unresolvedMode` 决定：`keep` 保留原 `{{...}}`（默认），`empty` 置空。

### 条件块

```
{{#if:os=Windows}}
Windows 上使用 `{{skillDir}}\bin\tool.exe`。
{{else}}
其他平台使用 `{{skillDir}}/bin/tool`。
{{/if}}
```

- `{{#if:条件}} ... {{else}} ... {{/if}}` 支持嵌套；`{{else}}` 可省略。
- 条件可为比较（`name=value`、`name!=value`）或真值判断。`os=Windows`、`platform=win32`、`env:CI=1`、`tool:python` 都合法。
- 比较在去除首尾空白后不区分大小写。真值为非空且不为 `false`、`0`、`no`、`off` 的解析结果。
- 未解析的条件视为 false；条件表达式不计入未解析绑定。两个分支中的表达式仍会被自动扫描发现。
- 真值条件可以携带回退值（`{{#if:env:CI|off}}`）：左侧未解析时用回退值判断真值。比较条件（`name=value`、`name!=value`）忽略回退值，左侧未解析即为 false。

### 绑定

在**设置 → 动态技能 → 绑定**中编辑。类型如下：

| 类型 | `value` | `args` | 结果 |
|---|---|---|---|
| `text` | 字面量文本（不展开变量） | 忽略 | 原样输出 |
| `tool` | 工具名、绝对路径或相对工作区路径 | 忽略 | 可执行文件绝对路径 |
| `path` | 路径（支持 `~`、`%VAR%`、`${VAR}`；相对路径按工作区解析） | 忽略 | 存在时返回绝对路径 |
| `env` | 环境变量名 | 忽略 | 环境变量值（未设置/为空则未解析） |
| `probe` | 可执行文件名或路径 | 参数（UI 中每行一个） | 命令 stdout 去除首尾空白 |

`probe` 不经过 shell（`execFile`），在会话工作区中执行，超时为 `probeTimeoutMs`；Windows 上的 `.cmd`/`.bat` 目标通过 `cmd.exe` 运行。请只配置你信任的探测命令：渲染技能时可能执行它们。

绑定示例：

- `{{path:toolchain}}` → 类型 `path`，值 `D:\Tools\arm-gcc`
- `{{tool:arm-gcc}}` → 类型 `tool`，值 `arm-none-eabi-gcc`
- `{{probe:git-head}}` → 类型 `probe`，值 `git`，参数 `rev-parse --short HEAD`
- `{{greeting}}` → 类型 `text`，值 `hello`

## 示例技能

```markdown
---
name: toolchain-notes
description: '本机工具链：{{path:toolchain|未配置}}；Python：{{tool:python|缺少}}。'
---

# 工具链说明

- 工作区：`{{workspace}}`
- 工具链：`{{path:toolchain|未配置}}`
- Python：`{{tool:python|缺少}}`
- Git HEAD：`{{probe:git-head|未知}}`

{{#if:os=Windows}}
Windows 说明见 `{{skillDir}}\references\windows.md`。
{{else}}
非 Windows 说明见 `{{skillDir}}/references/unix.md`。
{{/if}}
```

用 `/dynamic-demo`（或 `skill({ name: "dynamic-demo" })`）测试示例；示例还演示了转义与回退。

## 设置页

打开**设置 → 动态技能**，或**插件 → 动态技能**（插件页面会显示同一设置区块；适用时 bundle 行上会出现**配置**入口）。

- **启用**：临时停止遮蔽动态技能。静态文件仍提供原始内容，可用于对比原始与渲染结果。保存带修订号保护：草稿未保存期间若别处已更改设置，第一次点击保存只会警告而不会覆盖；再次点击保存才会覆盖；Host 侧的竞态会被拒绝并重新载入最新值。
- **绑定**：添加、编辑、删除显式绑定。编辑器会对与内置名冲突给出警告，并阻止非法名称、重名、空值或超长值以及非法探测参数。页面顶部的**占位符语法**速查表说明每种绑定应如何写入 `SKILL.md`。扫描后会显示每个绑定当前是否解析成功及失败原因。
- **自动扫描**：配置工具名、额外扫描根、深度、条目/时间预算和技能根目录。点击**扫描本机**会用当前草稿值运行 Host 扫描器。结果列出检测到的工具/路径/环境变量候选、按技能聚合的未解析引用、警告与扫描统计。点击候选的**添加**会把绑定加入草稿（保存后生效）。
- **技能**：列出扫描根中发现的全部技能，并显示动态/静态标签、已解析/未解析数量。点击**预览**会按草稿绑定渲染单个技能，展示每个占位符的解析值或错误，以及渲染后的描述与正文。**刷新技能**会清空提供方的目录缓存并重新扫描。草稿存在校验错误时，扫描与预览按钮会被禁用。
- **高级扫描设置**（位于「自动扫描」内）：`includeDefaultRoots`、`customSkillDirs`、`scanTools`、`scanRoots`、`scanDepth`、`scanMaxEntries`、`scanTimeoutMs`、`probeTimeoutMs`、`cacheTtlMs`、`unresolvedMode`。

页面通过一个需认证的 Host 路由与 Host 通信：`POST /dynamic-skills/api/rpc`，动作包括 `scan`、`preview`、`refresh`。该路由仅在 Web 服务器挂载时注册；核心技能提供方在无 Web 服务器时仍可工作。

预览与扫描默认使用最新注册的工作区（扫描摘要会显示解析后的路径），没有已注册工作区时回退到 Host 的部署默认目录；会话期提供方从不使用该回退值，始终按各自会话的工作区渲染。

## 自动扫描

自动扫描为以下来源收集候选：

1. `scanTools` 中的每个工具（默认 `python`、`python3`、`node`、`npm`、`pnpm`、`git`、`uv`、`ffmpeg`）。
2. 技能引用的工具名（`{{tool:name}}` 与无限定名称）。
3. 技能引用的路径名（`{{path:name}}`）。
4. 技能引用的环境变量名（`{{env:NAME}}`），只报告是否存在；候选不会包含环境变量值。已解析的绑定与预览会显示占位符实际产生的值，包括 `env` 绑定。

工具先在 `PATH` 上解析，再在 `scanRoots` 下做有界搜索。路径先直接检查，再在 `scanRoots` 下搜索。根搜索为迭代实现，跳过 `node_modules` 与 `.git`，遵守 `scanDepth`、`scanMaxEntries` 与共享的 `scanTimeoutMs` 预算；遇到不可读目录不会抛出异常。已有显式绑定的名称不会再作为自动候选提供。

技能发现使用与提供方相同的根目录。扫描器会渲染每个动态技能以报告未解析占位符，并为设置页返回描述与令牌诊断；静态技能按 DSH 文件系统提供方的原样返回（包括转义后的 `\{{` 文本），且不产生令牌。

## 配置参考

默认值定义在 `lib/host/schema.js`；所有字段都是 volatile，可实时编辑。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 是否提供渲染后的动态技能 |
| `includeDefaultRoots` | `true` | 是否包含项目和用户技能根 |
| `customSkillDirs` | `[]` | 额外技能根（rank 290）；相对路径按主目录解析 |
| `bindings` | `[]` | 显式绑定（`name`、`kind`、`value`、`args`、`description`） |
| `scanTools` | `python`、`python3`、`node`、`npm`、`pnpm`、`git`、`uv`、`ffmpeg` | 除被引用工具外还要检测的工具 |
| `scanRoots` | `[]` | 搜索工具与同名路径的额外目录；相对路径按主目录解析 |
| `scanDepth` | `2` | 根搜索深度（1–6） |
| `scanMaxEntries` | `2000` | 根搜索条目预算（50–20000） |
| `scanTimeoutMs` | `3000` | 根搜索时间预算（250–30000 ms） |
| `probeTimeoutMs` | `5000` | 探测超时（250–30000 ms） |
| `cacheTtlMs` | `30000` | 查找/探测缓存时长（0–600000 ms） |
| `unresolvedMode` | `keep` | 未解析占位符处理：`keep` 或 `empty` |

`customSkillDirs` 与 `scanRoots` 支持 `~`、`%VAR%`、`${VAR}`；相对路径按用户主目录解析。

## 安全与限制

- **探测命令的环境与 Windows shim。** 探测会继承 Host 进程环境（其中可能包含模型提供商凭据），以当前用户身份在会话工作区运行。Windows 上 `.cmd`/`.bat` 探测的路径与参数不得包含 `"`、`%`、`!`、CR 或 LF；因为 `cmd.exe` 会展开或错误引用它们，此类探测会被拒绝。
- **可信内容与探测命令。** 技能与绑定属于可信本地内容。占位符会渲染进模型可见的技能内容（构建技能目录时渲染描述，加载技能时渲染正文）。`probe` 绑定会执行你配置的命令；不要添加来自不可信来源的探测。渲染描述或正文时都可能执行探测，请保持其快速且无副作用。
- **设置路由。** `POST /dynamic-skills/api/rpc` 需要已认证的 DSH Web peer，不返回 CORS 头，拒绝未知动作。它可扫描已配置的根并读取已扫描的技能文件；不写文件、不修改配置。写入走常规设置服务。
- **仅本地执行主机。** 非本地执行主机的技能查询不会被本插件遮蔽；其项目技能由 DSH 的主机感知文件系统提供方读取与提供。
- **静态与动态。** 只有包含模板表达式的技能会被遮蔽。如果技能转义了所有表达式，将由文件系统提供方提供；只要含至少一个未转义表达式，渲染副本即胜出。
- **未解析令牌默认可见。** 使用回退值并借助预览排查；`unresolvedMode: "empty"` 可将其移除。
- **代码示例。** 代码块中的字面量 `{{...}}` 仍会被处理，除非写成 `\{{...}}`。
- **文件监视。** 插件监视已发现的根目录与 bundle 目录，并对缺失根每秒轮询。监视器漏掉的变更可通过**刷新技能**或保存设置来捕获。
- **扫描范围。** 工具只在 `PATH` 或配置的 `scanRoots` 中查找；有意不做全盘任意搜索。
- **设置页渲染**仅使用宿主主题 token 与自绘控件，运行时不导入任何 Harness Client 包。

## 开发与测试

```
cd dsh-dynamic-skills
node --test test/core.test.mjs        # 37 个单元测试（模板、发现、解析、扫描）
node test/client-smoke.mjs            # 在 VM 中加载 client.js；检查注册与首次渲染
node --check client.js

# 在 DSH shell 中（其中已设置 DSH_NODE_EXECUTABLE）：
.\test\run-electron-node.ps1 -Script "$PWD\test\host-integration.mjs"
```

`test/host-integration.mjs` 会在伪造的 Cordis 上下文中挂载 Host 半边，用临时工作区验证提供方、本地/非本地执行主机处理、工作区回退、RPC 处理器、扫描、动态与静态技能预览、刷新与错误路径；通过时输出 `ALL CHECKS PASSED`。按 Agent 的提供方注册与目录下发由真实运行验证，不在这个伪造上下文测试中覆盖。

Host 模块：

- `index.js` — 提供方注册、渲染、监视器、可选路由
- `lib/host/schema.js` — Config schema、默认值与归一化
- `lib/host/template.js` — 模板解析与渲染
- `lib/host/discovery.js` — 技能根发现与 frontmatter 解析
- `lib/host/resolver.js` — 绑定、本地工具/路径查找、探测、自动扫描
- `lib/host/api.js` — 需认证的设置 RPC
- `client.js` — 设置页（纯 lazy-CJS factory，通过浏览器模块表使用 React）
- `docs/CONTRACT.md` — 构建时使用的内部接口契约

`icon.svg` 为本插件原创插画；示例技能位于 `examples/dynamic-demo/SKILL.md`。

## 许可证

MIT
