/**
 * Dynamic skills — Web Client half.
 *
 * Registers the "Dynamic skills" settings page (Bindings, Auto-scan, Skills and
 * Preview) on the DSH Settings surface, plus its navigation icon. Plain
 * lazy-CJS module: React comes from the browser module table; Harness Client
 * packages are never imported. All copy is localized through the Client locale
 * service, all colors come from `--dsw-alias-*` theme tokens with fallbacks, and
 * the page talks to its Host half through one same-origin JSON RPC route.
 *
 * @module @local/dsh-dynamic-skills/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-dynamic-skills',
  factory(require) {
    'use strict';

    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    // ── constants ─────────────────────────────────────────────────────────
    const LOCALE_NS = 'dynamicSkills';
    const SECTION_ID = 'dynamic-skills';
    const SECTION_ORDER = 110;
    const RPC_PATH = 'dynamic-skills/api/rpc';
    const BINDING_KINDS = ['tool', 'path', 'env', 'text', 'probe'];
    const BUILTIN_NAMES = [
      'workspace', 'cwd', 'project', 'skillDir', 'skillName', 'skillPath', 'home', 'dshHome',
      'platform', 'os', 'arch', 'hostname', 'user', 'date', 'time', 'datetime', 'timestamp',
    ];
    const BINDING_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
    const LIMITS = {
      bindings: 200,
      customSkillDirs: 50,
      scanTools: 100,
      scanRoots: 50,
      bindingName: 80,
      bindingValue: 4096,
      bindingArgs: 32,
      bindingArg: 1024,
      bindingDescription: 512,
      directory: 1024,
      scanDepth: [1, 6],
      scanMaxEntries: [50, 20000],
      scanTimeoutMs: [250, 30000],
      probeTimeoutMs: [250, 30000],
      cacheTtlMs: [0, 600000],
    };
    const NUMERIC_FIELDS = [
      ['scanDepth', 'scanDepthText', LIMITS.scanDepth],
      ['scanMaxEntries', 'scanMaxEntriesText', LIMITS.scanMaxEntries],
      ['scanTimeoutMs', 'scanTimeoutMsText', LIMITS.scanTimeoutMs],
      ['probeTimeoutMs', 'probeTimeoutMsText', LIMITS.probeTimeoutMs],
      ['cacheTtlMs', 'cacheTtlMsText', LIMITS.cacheTtlMs],
    ];
    const LIST_FIELDS = [
      ['customSkillDirs', 'customSkillDirsText', LIMITS.customSkillDirs, 'errCustomDirsTooMany'],
      ['scanTools', 'scanToolsText', LIMITS.scanTools, 'errScanToolsTooMany'],
      ['scanRoots', 'scanRootsText', LIMITS.scanRoots, 'errScanRootsTooMany'],
    ];
    const DEFAULT_SCAN_TOOLS = ['python', 'python3', 'node', 'npm', 'pnpm', 'git', 'uv', 'ffmpeg'];
    const DEFAULT_CONFIG = {
      enabled: true,
      includeDefaultRoots: true,
      customSkillDirs: [],
      bindings: [],
      scanTools: DEFAULT_SCAN_TOOLS,
      scanRoots: [],
      scanDepth: 2,
      scanMaxEntries: 2000,
      scanTimeoutMs: 3000,
      probeTimeoutMs: 5000,
      cacheTtlMs: 30000,
      unresolvedMode: 'keep',
    };
    const EMPTY_SNAPSHOT = {
      status: 'loading',
      value: undefined,
      revision: undefined,
      writable: false,
    };
    const KIND_LABEL_KEYS = {
      tool: 'kindTool',
      path: 'kindPath',
      env: 'kindEnv',
      text: 'kindText',
      probe: 'kindProbe',
    };
    const VALUE_PLACEHOLDER_KEYS = {
      tool: 'valuePlaceholderTool',
      path: 'valuePlaceholderPath',
      env: 'valuePlaceholderEnv',
      text: 'valuePlaceholderText',
      probe: 'valuePlaceholderProbe',
    };

    // ── dictionaries (complete in both languages) ─────────────────────────
    const EN = {
      navLabel: 'Dynamic skills',
      title: 'Dynamic skills',
      subtitle: 'Local skills whose description or body contains template placeholders. At session start the Host renders those placeholders from this machine and the session workspace before the model sees the skill; static skills are left untouched.',
      enabled: 'Enabled',
      enabledHint: 'Serve rendered dynamic skills in sessions.',
      disabledNotice: 'Dynamic skills are off. Their files remain visible to the model as static skills through the filesystem provider.',
      readOnlyBanner: 'Settings are read-only in this environment. You can scan and preview, but changes cannot be saved.',
      save: 'Save',
      saving: 'Saving…',
      reset: 'Reset',
      resetTitle: 'Discard unsaved edits and restore the last saved settings.',
      statusSaving: 'Saving changes…',
      statusDirty: 'Unsaved changes',
      dirtyLeaveHint: 'Leaving settings discards this draft.',
      statusClean: 'All changes saved',
      statusNotSaved: 'Not saved',
      statusSaved: 'Changes saved. New settings apply to the next skill lookup.',
      statusReset: 'Draft reset to the last saved settings.',
      statusInvalid: 'Validation issues: {n}. Fix them before saving.',
      dismissNotice: 'Dismiss',
      loading: 'Loading settings…',
      loadingHint: 'Waiting for the Host to publish the Dynamic skills configuration.',
      unavailableTitle: 'Dynamic skills settings are unavailable',
      unavailableBody: 'The Host did not expose the “dynamic-skills” configuration to this page. The plugin may be disabled, still loading, or incompatible with this DSH version.',
      unavailableHint: 'Enable the plugin in Plugins, then reload this page.',
      reloadPage: 'Reload page',
      closeSettings: 'Close',
      retry: 'Try again',

      bindingsTitle: 'Bindings',
      bindingsDesc: 'Explicit values for placeholders. Bindings resolve in the session workspace and take priority over automatic detection; use them for tools, paths, environment variables, literal text, or probe commands.',
      bindingsEmptyTitle: 'No bindings yet',
      bindingsEmptyBody: 'Add a binding to pin a value to a name used in your skills, such as a local toolchain path or a probe that prints the current git branch.',
      addBinding: 'Add binding',
      removeBinding: 'Remove',
      removeBindingAria: 'Remove binding {name}',
      bindingRowLabel: 'Binding {n}',
      bindingName: 'Name',
      bindingNamePlaceholder: 'e.g. python',
      bindingKind: 'Kind',
      bindingValue: 'Value',
      bindingArgs: 'Arguments',
      bindingArgsHint: 'One argument per line; spaces inside a line are kept. The probe runs without a shell.',
      bindingArgsPlaceholder: 'One argument per line',
      bindingDescription: 'Description',
      bindingDescriptionPlaceholder: 'Optional note for this binding',
      kindTool: 'Tool',
      kindPath: 'Path',
      kindEnv: 'Environment',
      kindText: 'Text',
      kindProbe: 'Probe',
      valuePlaceholderTool: 'Executable name or path',
      valuePlaceholderPath: 'File or directory path',
      valuePlaceholderEnv: 'Environment variable name',
      valuePlaceholderText: 'Literal text',
      valuePlaceholderProbe: 'Executable name or path',
      kindsLegend: 'tool resolves an executable; path resolves a file or directory; env resolves a variable name; text is literal; probe runs a command and uses its trimmed stdout.',
      syntaxTitle: 'Placeholder syntax cheat sheet',
      syntaxIntro: 'Placeholders go in the description, whenToUse, or Markdown body of any SKILL.md under the scanned roots. They are filled from this machine and the session workspace before the model sees the skill.',
      syntaxTool: 'Tool: auto-detects python on PATH or scan roots; a tool binding named python overrides it.',
      syntaxPath: 'Path binding named toolchain (or a path resolved from that name).',
      syntaxText: 'Text binding named greeting; the explicit form is var:greeting.',
      syntaxEnv: 'Env binding, otherwise the Host environment variable NAME.',
      syntaxProbe: 'Probe binding: runs its command and uses trimmed stdout.',
      syntaxBuiltin: 'Built-in session/machine value. Also project, skillDir, home, dshHome, os, arch, date, hostname, …',
      syntaxFallback: 'Literal fallback used when the value is unresolved.',
      syntaxCondition: 'Conditional block: os, platform, env:NAME, tool:name and = / != comparisons work; else is optional.',
      syntaxEscape: 'Escape with a backslash to output a literal placeholder.',
      syntaxMore: 'Spaces inside braces are optional. Full reference: README.md in the plugin folder.',
      errNameRequired: 'Name is required.',
      errNameLength: 'Name must be at most 80 characters.',
      errNameInvalid: 'Use letters, digits, dots, dashes, or underscores, starting with a letter or digit.',
      errNameDuplicate: 'Another binding already uses this name.',
      errValueRequired: 'Value is required.',
      errValueTooLong: 'Value must be at most 4096 characters.',
      errArgsTooMany: 'At most 32 probe arguments are allowed.',
      errArgTooLong: 'Argument {n} is longer than 1024 characters.',
      errDescriptionTooLong: 'Description must be at most 512 characters.',
      errTooManyBindings: 'At most 200 bindings are allowed.',
      warnBuiltin: '“{name}” is a built-in placeholder name. Built-ins take priority unless you reference this binding as var:{name}.',
      bindingScanHint: 'Scan this machine to check whether bindings resolve. Statuses below come from the last scan.',
      bindingStatusResolved: 'Resolved',
      bindingStatusUnresolved: 'Unresolved',
      bindingStatusChanged: 'Changed since the last scan; scan again to check.',
      bindingStatusNotScanned: 'Not in the last scan; run a scan to check.',
      sourceVia: 'via {source}',
      sourceBinding: 'binding',
      sourcePath: 'PATH',
      sourceScan: 'scan',
      sourceEnv: 'environment',
      sourceBuiltin: 'built-in',
      sourceProbe: 'probe',
      sourceTool: 'tool',

      scanTitle: 'Auto-scan',
      scanDesc: 'Scan this machine for tools, paths, and environment variables that skills can reference. Scans and previews use the draft settings and the newest registered workspace (the scan summary shows the resolved path); nothing is persisted until you save.',
      advancedTitle: 'Advanced scan settings',
      advancedDesc: 'These options are used by scans and previews, and saved with the page.',
      includeDefaultRoots: 'Include default skill roots',
      includeDefaultRootsHint: 'Scan project .dsh/skills and .agents/skills, the DSH home skills directory, and user agent skills, in addition to custom directories.',
      customSkillDirs: 'Custom skill directories',
      customSkillDirsHint: 'One directory per line. Relative paths resolve against your home directory; ~, %VAR%, and ${VAR} expand.',
      scanRoots: 'Extra scan roots',
      scanRootsHint: 'One directory per line. Tools and named paths are searched here after PATH and direct paths.',
      scanTools: 'Tools to look for',
      scanToolsHint: 'One executable name per line. Detected tools appear as one-click candidates.',
      scanDepth: 'Scan depth',
      scanMaxEntries: 'Max entries',
      scanTimeoutMs: 'Scan timeout (ms)',
      probeTimeoutMs: 'Probe timeout (ms)',
      cacheTtlMs: 'Cache TTL (ms)',
      scanDepthHint: 'Directory levels searched under each scan root (1–6).',
      scanMaxEntriesHint: 'Filesystem entries visited per scan (50–20000).',
      scanTimeoutHint: 'Time budget for searching scan roots (250–30000 ms).',
      probeTimeoutHint: 'How long a probe may run before it is treated as unresolved (250–30000 ms).',
      cacheTtlHint: 'How long resolved tools, paths, and probes are cached (0–600000 ms; 0 disables caching).',
      unresolvedMode: 'Unresolved placeholders',
      unresolvedModeHint: 'What to render when a placeholder has no fallback and cannot be resolved.',
      unresolvedKeep: 'Keep the raw placeholder',
      unresolvedEmpty: 'Replace with empty text',
      scanButton: 'Scan this machine',
      scanning: 'Scanning…',
      scanAgain: 'Scan again',
      scanIdleTitle: 'No scan yet',
      scanIdleBody: 'Run a scan to detect tools, paths, and environment variables on this machine and to check whether your bindings resolve.',
      scanFailed: 'Scan failed',
      scanResultsTitle: 'Scan results',
      scanSummaryDuration: 'Completed in {ms} ms',
      scanSummaryTools: 'Tools checked: {n}',
      scanSummaryRoots: 'Scan roots: {n}',
      scanSummarySkills: 'Skills: {n} ({dynamic} dynamic, {static} static)',
      scanSummaryCandidates: 'Candidates: {n}',
      scanSummaryUnresolved: 'Unresolved: {n}',
      scanSummaryWarnings: 'Warnings: {n}',
      scanSummaryBindings: 'Bindings: {resolved} resolved, {unresolved} unresolved',
      scanTimedOut: 'The scan budget expired before every root was searched; results may be incomplete. Increase the scan timeout or depth, or narrow the scan roots.',
      scanStale: 'Settings changed since this scan. Scan again for up-to-date results.',
      scanBlockedInvalid: 'Fix the validation issues in this draft before scanning or previewing.',
      scanEnvironment: 'Environment',
      scanSummaryWorkspace: 'Workspace',
      scanSummaryProject: 'Project root',
      candidatesTitle: 'Detected candidates',
      candidatesEmpty: 'No tool, path, or environment candidates were detected.',
      candidateAdd: 'Add',
      candidateAdded: 'Added',
      candidateReplace: 'Replace',
      candidateInvalidName: 'This name is not valid as a binding name, so it cannot be added here.',
      candidateGroupTools: 'Tools ({n})',
      candidateGroupPaths: 'Paths ({n})',
      candidateGroupEnvs: 'Environment variables ({n})',
      candidateGroupOther: 'Other candidates ({n})',
      candidateSourcePath: 'Found on PATH',
      candidateSourceScan: 'Found under scan roots',
      candidateSourceInline: 'Resolved as a path',
      candidateSourceEnv: 'Set in the Host environment',
      candidateSourceUnknown: 'Detected',
      candidatesAddHint: 'Add a candidate to the draft, then save to persist it.',
      unresolvedTitle: 'Unresolved references',
      unresolvedEmpty: 'Every placeholder in the scanned skills resolved.',
      unresolvedOtherSkills: 'Other skills',
      warningsTitle: 'Warnings',
      errNumberInvalid: 'Enter a whole number between {min} and {max}.',
      errCustomDirsTooMany: 'At most 50 custom skill directories are allowed.',
      errScanToolsTooMany: 'At most 100 scan tools are allowed.',
      errScanRootsTooMany: 'At most 50 scan roots are allowed.',
      errListEntryTooLong: 'Each entry must be at most 1024 characters.',

      skillsTitle: 'Skills',
      skillsDesc: 'Skills discovered in the scanned roots. Preview renders one skill with the current draft bindings and shows how each placeholder resolves.',
      refreshSkills: 'Refresh skills',
      refreshingSkills: 'Refreshing…',
      skillsRefreshed: 'Skill catalog refreshed and scanned again.',
      skillsRefreshFailed: 'Could not refresh skills: {detail}',
      skillsRefreshScanFailed: 'Provider cache cleared, but the rescan failed: {detail}',
      skillsCount: '{n} found',
      skillsEmptyTitle: 'No skills scanned yet',
      skillsEmptyBody: 'Run Scan this machine to discover skills in the configured roots, or Refresh skills to clear the provider cache and scan again.',
      skillsNoneTitle: 'No skills found',
      skillsNoneBody: 'No SKILL.md files were found in the scanned roots. Check the configured roots and custom skill directories, then scan again.',
      skillDynamic: 'Dynamic',
      skillStatic: 'Static',
      skillTokens: 'Placeholders: {n}',
      skillNoPlaceholders: 'No placeholders',
      skillUnresolved: 'Unresolved: {n}',
      skillPreview: 'Preview',
      skillHidePreview: 'Hide preview',
      skillPreviewAria: 'Preview {name}',
      skillHidePreviewAria: 'Hide preview for {name}',
      skillPathLabel: 'Path',
      skillError: 'Discovery error: {message}',
      unnamedSkill: '(unnamed skill)',
      sourceProjectDsh: 'Project .dsh',
      sourceProjectAgents: 'Project .agents',
      sourceCustom: 'Custom',
      sourceUserDsh: 'User .dsh',
      sourceUserAgents: 'User .agents',
      previewTitle: 'Preview',
      previewLoading: 'Rendering preview…',
      previewFailed: 'Preview failed',
      previewRefresh: 'Render again',
      previewClose: 'Close preview',
      previewMeta: 'Rendered in {ms} ms',
      previewDescription: 'Description',
      previewWhenToUse: 'When to use',
      previewContent: 'Rendered content',
      previewTokens: 'Placeholder diagnostics',
      previewTokensSummary: 'Tokens: {total} · Unresolved: {unresolved} · Fallbacks: {fallbacks}',
      previewNoTokens: 'This skill has no template tokens; its description and content are served as written.',
      previewUnresolvedNotice: 'Unresolved placeholders: {n}. They are highlighted below.',
      previewStale: 'Settings changed since this preview. Render again to refresh it.',
      previewRolePlaceholder: 'Placeholder',
      previewRoleCondition: 'Condition',
      previewFieldDescription: 'Description',
      previewFieldWhenToUse: 'When to use',
      previewFieldContent: 'Content',
      tokenResolved: 'Resolved',
      tokenFallback: 'Fallback',
      tokenUnresolved: 'Unresolved',
      tokenConditionTrue: 'Matched',
      tokenConditionFalse: 'Not matched',
      tokenNoValue: 'No value',
      tokenUnresolvedReason: 'Could not be resolved.',
      emptyValue: '(empty)',

      errorNetwork: 'Could not reach the Dynamic skills service. Check that the Host is running and try again.',
      errorUnauthorized: 'The Host refused the request (authentication required). Reload the app and sign in again.',
      errorRouteMissing: 'The Dynamic skills service route is not available in this Host. Check that the plugin Web half is enabled and the Web server is mounted.',
      errorBadEnvelope: 'The Host returned an unexpected response.',
      errorServer: 'The Host reported: {detail}',
      errorHttp: 'The request failed (HTTP {status}).',
      errorUnexpected: 'Unexpected error.',
      errorNotReady: 'The settings are not ready to save yet. Wait for the configuration to load and try again.',
      statusSaveRefused: 'Not saved. The Host refused the change, or settings were updated elsewhere; the latest settings were reloaded. Review your edits, then click Save again to retry or Reset to discard them.',
      statusSaveStale: 'Settings changed elsewhere while you were editing. Nothing was saved. Click Save again to overwrite the newer settings, or Reset to discard your draft and load them.',
      statusSaveFailed: 'Not saved: {detail}',
    };

    const ZH = {
      navLabel: '动态技能',
      title: '动态技能',
      subtitle: '描述或正文中包含模板占位符的本地技能。会话开始时，Host 会使用本机与会话工作区的实际值渲染这些占位符，再交给模型；静态技能保持原样。',
      enabled: '已启用',
      enabledHint: '在会话中提供渲染后的动态技能。',
      disabledNotice: '动态技能已关闭。其文件仍会作为静态技能由文件系统提供方提供给模型。',
      readOnlyBanner: '当前环境中的设置为只读。你可以扫描和预览，但无法保存更改。',
      save: '保存',
      saving: '正在保存…',
      reset: '重置',
      resetTitle: '放弃未保存的修改，恢复为上次保存的设置。',
      statusSaving: '正在保存更改…',
      statusDirty: '有未保存的更改',
      dirtyLeaveHint: '离开设置页将丢弃此草稿。',
      statusClean: '所有更改已保存',
      statusNotSaved: '未保存',
      statusSaved: '更改已保存。新设置将在下一次技能查询时生效。',
      statusReset: '草稿已恢复为上次保存的设置。',
      statusInvalid: '校验问题：{n} 个，请修正后再保存。',
      dismissNotice: '关闭提示',
      loading: '正在加载设置…',
      loadingHint: '正在等待 Host 发布动态技能配置。',
      unavailableTitle: '动态技能设置不可用',
      unavailableBody: 'Host 未向此页面提供 “dynamic-skills” 配置。插件可能已停用、仍在加载，或与当前 DSH 版本不兼容。',
      unavailableHint: '请在「插件」中启用该插件后重新加载此页面。',
      reloadPage: '重新加载页面',
      closeSettings: '关闭',
      retry: '重试',

      bindingsTitle: '绑定',
      bindingsDesc: '占位符的显式取值。绑定会在会话工作区中解析，并优先于自动检测；可用于工具、路径、环境变量、字面文本或探测命令。',
      bindingsEmptyTitle: '尚未添加绑定',
      bindingsEmptyBody: '添加绑定，可将某个值固定到技能中使用的名称，例如本地工具链路径，或输出当前 git 分支的探测命令。',
      addBinding: '添加绑定',
      removeBinding: '移除',
      removeBindingAria: '移除绑定 {name}',
      bindingRowLabel: '绑定 {n}',
      bindingName: '名称',
      bindingNamePlaceholder: '例如 python',
      bindingKind: '类型',
      bindingValue: '值',
      bindingArgs: '参数',
      bindingArgsHint: '每行一个参数；行内空格会保留。探测命令不经过 shell。',
      bindingArgsPlaceholder: '每行一个参数',
      bindingDescription: '说明',
      bindingDescriptionPlaceholder: '此绑定的可选说明',
      kindTool: '工具',
      kindPath: '路径',
      kindEnv: '环境变量',
      kindText: '文本',
      kindProbe: '探测',
      valuePlaceholderTool: '可执行文件名或路径',
      valuePlaceholderPath: '文件或目录路径',
      valuePlaceholderEnv: '环境变量名',
      valuePlaceholderText: '字面文本',
      valuePlaceholderProbe: '可执行文件名或路径',
      kindsLegend: 'tool 解析可执行文件；path 解析文件或目录；env 解析变量名；text 为字面文本；probe 运行命令并取去除首尾空白后的标准输出。',
      syntaxTitle: '占位符语法速查',
      syntaxIntro: '占位符写在已扫描根目录下任意 SKILL.md 的 description、whenToUse 或 Markdown 正文中；模型看到技能前，Host 会用本机和会话工作区的值填充它们。',
      syntaxTool: '工具：自动在 PATH 或扫描根目录中查找 python；名为 python 的 tool 绑定优先。',
      syntaxPath: '名为 toolchain 的 path 绑定（或按该名称解析出的路径）。',
      syntaxText: '名为 greeting 的 text 绑定；显式写法为 var:greeting。',
      syntaxEnv: '优先使用名为 NAME 的 env 绑定，否则读取 Host 环境变量 NAME。',
      syntaxProbe: 'probe 绑定：运行其命令并采用去除首尾空白后的标准输出。',
      syntaxBuiltin: '会话/本机内置值。另有 project、skillDir、home、dshHome、os、arch、date、hostname 等。',
      syntaxFallback: '无法解析时使用的字面回退值。',
      syntaxCondition: '条件块：支持 os、platform、env:NAME、tool:name 以及 = / != 比较；else 可省略。',
      syntaxEscape: '在花括号前加反斜杠，输出字面占位符。',
      syntaxMore: '花括号内的空格可省略。完整参考见插件目录下的 README.md。',
      errNameRequired: '名称为必填项。',
      errNameLength: '名称最多 80 个字符。',
      errNameInvalid: '只能使用字母、数字、点、短横线或下划线，并以字母或数字开头。',
      errNameDuplicate: '已有其他绑定使用此名称。',
      errValueRequired: '值为必填项。',
      errValueTooLong: '值最多 4096 个字符。',
      errArgsTooMany: '探测参数最多 32 个。',
      errArgTooLong: '第 {n} 个参数超过 1024 个字符。',
      errDescriptionTooLong: '说明最多 512 个字符。',
      errTooManyBindings: '最多允许 200 个绑定。',
      warnBuiltin: '“{name}” 是内置占位符名称。除非通过 var:{name} 引用此绑定，否则内置值优先。',
      bindingScanHint: '点击「扫描本机」以检查绑定是否可以解析；下方状态来自上次扫描。',
      bindingStatusResolved: '可解析',
      bindingStatusUnresolved: '无法解析',
      bindingStatusChanged: '自上次扫描后已修改，请重新扫描检查。',
      bindingStatusNotScanned: '上次扫描中未包含；运行扫描即可检查。',
      sourceVia: '来源：{source}',
      sourceBinding: '绑定',
      sourcePath: 'PATH',
      sourceScan: '扫描',
      sourceEnv: '环境变量',
      sourceBuiltin: '内置',
      sourceProbe: '探测',
      sourceTool: '工具',

      scanTitle: '自动扫描',
      scanDesc: '扫描本机上的工具、路径和环境变量，供技能引用。扫描和预览使用本页草稿设置以及最新注册的工作区（扫描摘要会显示解析后的路径）；保存后才会持久化。',
      advancedTitle: '高级扫描设置',
      advancedDesc: '这些选项用于扫描和预览，并随页面一起保存。',
      includeDefaultRoots: '包含默认技能根目录',
      includeDefaultRootsHint: '除自定义目录外，还扫描项目的 .dsh/skills 和 .agents/skills、DSH 主目录下的技能目录以及用户代理技能目录。',
      customSkillDirs: '自定义技能目录',
      customSkillDirsHint: '每行一个目录。相对路径基于用户主目录解析；支持 ~、%VAR% 和 ${VAR} 展开。',
      scanRoots: '额外扫描根目录',
      scanRootsHint: '每行一个目录。工具和命名路径会在 PATH 与直接路径之后到这里查找。',
      scanTools: '要查找的工具',
      scanToolsHint: '每行一个可执行文件名。检测到的工具会显示为一键添加的候选项。',
      scanDepth: '扫描深度',
      scanMaxEntries: '最大条目数',
      scanTimeoutMs: '扫描超时（毫秒）',
      probeTimeoutMs: '探测超时（毫秒）',
      cacheTtlMs: '缓存有效期（毫秒）',
      scanDepthHint: '每个扫描根目录下搜索的目录层数（1–6）。',
      scanMaxEntriesHint: '每次扫描访问的文件系统条目上限（50–20000）。',
      scanTimeoutHint: '搜索扫描根目录的时间预算（250–30000 毫秒）。',
      probeTimeoutHint: '探测命令运行多久后视为无法解析（250–30000 毫秒）。',
      cacheTtlHint: '已解析的工具、路径和探测结果的缓存时长（0–600000 毫秒；0 表示不缓存）。',
      unresolvedMode: '无法解析的占位符',
      unresolvedModeHint: '当占位符没有回退值且无法解析时渲染的内容。',
      unresolvedKeep: '保留原始占位符',
      unresolvedEmpty: '替换为空文本',
      scanButton: '扫描本机',
      scanning: '正在扫描…',
      scanAgain: '重新扫描',
      scanIdleTitle: '尚未扫描',
      scanIdleBody: '运行扫描，检测本机上的工具、路径和环境变量，并检查绑定是否可以解析。',
      scanFailed: '扫描失败',
      scanResultsTitle: '扫描结果',
      scanSummaryDuration: '耗时 {ms} 毫秒',
      scanSummaryTools: '已检查工具：{n}',
      scanSummaryRoots: '扫描根目录：{n}',
      scanSummarySkills: '技能：{n} 个（动态 {dynamic}，静态 {static}）',
      scanSummaryCandidates: '候选项：{n}',
      scanSummaryUnresolved: '未解析：{n}',
      scanSummaryWarnings: '警告：{n}',
      scanSummaryBindings: '绑定：可解析 {resolved} 个，无法解析 {unresolved} 个',
      scanTimedOut: '扫描预算在搜索完所有根目录前已耗尽，结果可能不完整。请增加扫描超时或深度，或缩小扫描根目录范围。',
      scanStale: '设置在此次扫描后已更改，请重新扫描以获取最新结果。',
      scanBlockedInvalid: '请先修正草稿中的校验问题，再扫描或预览。',
      scanEnvironment: '环境',
      scanSummaryWorkspace: '工作区',
      scanSummaryProject: '项目根目录',
      candidatesTitle: '检测到的候选项',
      candidatesEmpty: '未检测到工具、路径或环境变量候选项。',
      candidateAdd: '添加',
      candidateAdded: '已添加',
      candidateReplace: '替换',
      candidateInvalidName: '该名称不符合绑定名称规则，无法在此添加。',
      candidateGroupTools: '工具（{n}）',
      candidateGroupPaths: '路径（{n}）',
      candidateGroupEnvs: '环境变量（{n}）',
      candidateGroupOther: '其他候选项（{n}）',
      candidateSourcePath: '在 PATH 中找到',
      candidateSourceScan: '在扫描根目录中找到',
      candidateSourceInline: '按路径解析',
      candidateSourceEnv: '在 Host 环境中已设置',
      candidateSourceUnknown: '已检测',
      candidatesAddHint: '将候选项添加到草稿，保存后才会持久化。',
      unresolvedTitle: '未解析的引用',
      unresolvedEmpty: '已扫描技能中的所有占位符均已解析。',
      unresolvedOtherSkills: '其他技能',
      warningsTitle: '警告',
      errNumberInvalid: '请输入 {min} 到 {max} 之间的整数。',
      errCustomDirsTooMany: '自定义技能目录最多 50 个。',
      errScanToolsTooMany: '扫描工具最多 100 个。',
      errScanRootsTooMany: '扫描根目录最多 50 个。',
      errListEntryTooLong: '每一项最多 1024 个字符。',

      skillsTitle: '技能',
      skillsDesc: '在已扫描根目录中发现的技能。预览会使用当前草稿绑定渲染某个技能，并显示每个占位符的解析结果。',
      refreshSkills: '刷新技能',
      refreshingSkills: '正在刷新…',
      skillsRefreshed: '技能目录已刷新并重新扫描。',
      skillsRefreshFailed: '无法刷新技能：{detail}',
      skillsRefreshScanFailed: '已清除提供方缓存，但重新扫描失败：{detail}',
      skillsCount: '找到 {n} 个',
      skillsEmptyTitle: '尚未扫描技能',
      skillsEmptyBody: '运行「扫描本机」以发现已配置根目录中的技能，或点击「刷新技能」清除提供方缓存后重新扫描。',
      skillsNoneTitle: '未找到技能',
      skillsNoneBody: '在已扫描的根目录中未找到 SKILL.md 文件。请检查配置的根目录和自定义技能目录后重新扫描。',
      skillDynamic: '动态',
      skillStatic: '静态',
      skillTokens: '占位符：{n}',
      skillNoPlaceholders: '无占位符',
      skillUnresolved: '未解析：{n}',
      skillPreview: '预览',
      skillHidePreview: '收起预览',
      skillPreviewAria: '预览 {name}',
      skillHidePreviewAria: '收起 {name} 的预览',
      skillPathLabel: '路径',
      skillError: '发现错误：{message}',
      unnamedSkill: '（未命名技能）',
      sourceProjectDsh: '项目 .dsh',
      sourceProjectAgents: '项目 .agents',
      sourceCustom: '自定义',
      sourceUserDsh: '用户 .dsh',
      sourceUserAgents: '用户 .agents',
      previewTitle: '预览',
      previewLoading: '正在渲染预览…',
      previewFailed: '预览失败',
      previewRefresh: '重新渲染',
      previewClose: '关闭预览',
      previewMeta: '渲染耗时 {ms} 毫秒',
      previewDescription: '描述',
      previewWhenToUse: '适用场景',
      previewContent: '渲染后的正文',
      previewTokens: '占位符诊断',
      previewTokensSummary: '标记：{total} · 未解析：{unresolved} · 回退：{fallbacks}',
      previewNoTokens: '此技能中没有模板标记，其描述和正文按原样提供。',
      previewUnresolvedNotice: '未解析的占位符：{n} 个，已在下方高亮显示。',
      previewStale: '设置在此次预览后已更改，请重新渲染以更新。',
      previewRolePlaceholder: '占位符',
      previewRoleCondition: '条件',
      previewFieldDescription: '描述',
      previewFieldWhenToUse: '适用场景',
      previewFieldContent: '正文',
      tokenResolved: '已解析',
      tokenFallback: '回退值',
      tokenUnresolved: '未解析',
      tokenConditionTrue: '条件成立',
      tokenConditionFalse: '条件不成立',
      tokenNoValue: '无值',
      tokenUnresolvedReason: '无法解析。',
      emptyValue: '（空）',

      errorNetwork: '无法连接动态技能服务。请确认 Host 正在运行后重试。',
      errorUnauthorized: 'Host 拒绝了请求（需要身份验证）。请重新加载应用并再次登录。',
      errorRouteMissing: '当前 Host 未提供动态技能服务路由。请确认插件的 Web 部分已启用且 Web 服务器已挂载。',
      errorBadEnvelope: 'Host 返回了无法识别的响应。',
      errorServer: 'Host 报告：{detail}',
      errorHttp: '请求失败（HTTP {status}）。',
      errorUnexpected: '发生意外错误。',
      errorNotReady: '设置尚未准备好保存。请等待配置加载完成后重试。',
      statusSaveRefused: '未保存。Host 拒绝了本次更改，或设置已在其他地方更新；已重新加载最新设置。请检查修改后再次点击保存重试，或点击重置放弃草稿。',
      statusSaveStale: '编辑期间设置已在其他地方更新，本次未保存。再次点击保存将覆盖较新的设置；点击重置可放弃草稿并载入最新设置。',
      statusSaveFailed: '未保存：{detail}',
    };

    const CSS = `
.dsk-root {
  --dsk-fg: var(--dsw-alias-label-primary, #1f2329);
  --dsk-fg-2: var(--dsw-alias-label-secondary, #5b6472);
  --dsk-fg-3: var(--dsw-alias-label-tertiary, #7a8291);
  --dsk-fg-on-brand: var(--dsw-alias-label-primary-foreground, #ffffff);
  --dsk-bg-1: var(--dsw-alias-bg-layer-1, #ffffff);
  --dsk-bg-2: var(--dsw-alias-bg-layer-2, #f5f6f9);
  --dsk-bg-base: var(--dsw-alias-bg-base, #ffffff);
  --dsk-border-1: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  --dsk-border-2: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12));
  --dsk-border-3: var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.16));
  --dsk-border-4: var(--dsw-alias-border-l4, rgba(0, 0, 0, 0.2));
  --dsk-brand: var(--dsw-alias-brand-primary, #3b5bdb);
  --dsk-brand-fill: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #3b5bdb));
  --dsk-brand-hover: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary, #2f4bc0));
  --dsk-hover: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.05));
  --dsk-active: var(--dsw-alias-interactive-bg-active, rgba(0, 0, 0, 0.09));
  --dsk-success: var(--dsw-alias-state-success-primary, #1a7f37);
  --dsk-warn: var(--dsw-alias-state-warn-primary, #b26a00);
  --dsk-error: var(--dsw-alias-state-error-primary, #d93025);
  --dsk-switch-off: var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.16));
  --dsk-switch-thumb: var(--dsw-alias-switch-thumb, #ffffff);
  --dsk-focus: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #3b5bdb));
  display: flex;
  flex-direction: column;
  gap: 18px;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  padding: 8px 0 24px;
  color: var(--dsk-fg);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  overflow-wrap: anywhere;
  box-sizing: border-box;
}
.dsk-root *,
.dsk-root *::before,
.dsk-root *::after { box-sizing: border-box; }
.dsk-root :focus-visible {
  outline: 2px solid var(--dsk-focus);
  outline-offset: 2px;
}
.dsk-header { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dsk-header-top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px 18px; min-width: 0; }
.dsk-header-copy { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 280px; }
.dsk-title { margin: 0; font-size: 18px; line-height: 28px; font-weight: 500; color: var(--dsk-fg); }
.dsk-subtitle { margin: 0; max-width: 76ch; font-size: 13px; line-height: 20px; color: var(--dsk-fg-2); }
.dsk-header-toggle { flex: 0 0 auto; display: flex; align-items: flex-start; gap: 8px; min-width: 0; padding-top: 2px; }
.dsk-toggle-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.dsk-switch-label { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsk-fg); }
.dsk-toggle-hint { font-size: 12px; line-height: 17px; color: var(--dsk-fg-2); }
.dsk-header-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; min-width: 0; }
.dsk-status { display: inline-flex; align-items: center; gap: 6px; min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsk-fg-2); }
.dsk-status--warn { color: var(--dsk-warn); }
.dsk-status--error { color: var(--dsk-error); }
.dsk-status--success { color: var(--dsk-success); }
.dsk-status--neutral { color: var(--dsk-fg-2); }
.dsk-status-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--dsk-fg-3); }
.dsk-status--warn .dsk-status-dot { background: var(--dsk-warn); }
.dsk-status--error .dsk-status-dot { background: var(--dsk-error); }
.dsk-status--success .dsk-status-dot { background: var(--dsk-success); }
.dsk-status-dot--success { background: var(--dsk-success); }
.dsk-status-dot--error { background: var(--dsk-error); }
.dsk-banner {
  display: flex; align-items: flex-start; gap: 8px; min-width: 0; padding: 9px 12px;
  border: 0.5px solid var(--dsk-border-2); border-radius: 10px;
  background: var(--dsk-bg-1); color: var(--dsk-fg-2); font-size: 12.5px; line-height: 19px;
}
.dsk-banner strong { color: var(--dsk-fg); font-weight: 600; }
.dsk-alert {
  display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 12px;
  min-width: 0; padding: 9px 12px; border: 0.5px solid var(--dsk-border-2); border-radius: 10px;
  background: var(--dsk-bg-1); color: var(--dsk-fg); font-size: 12.5px; line-height: 19px;
}
.dsk-alert--error { border-color: var(--dsk-error); }
.dsk-alert--warn { border-color: var(--dsk-warn); }
.dsk-alert--success { border-color: var(--dsk-success); }
.dsk-alert--inline { margin-top: 2px; }
.dsk-alert-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 200px; }
.dsk-alert-title { font-weight: 600; }
.dsk-section { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dsk-section-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 6px 12px; min-width: 0; }
.dsk-section-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 260px; }
.dsk-section-title { margin: 0; font-size: 14px; line-height: 22px; font-weight: 600; color: var(--dsk-fg); }
.dsk-section-desc { margin: 0; max-width: 80ch; font-size: 12.5px; line-height: 19px; color: var(--dsk-fg-2); }
.dsk-section-aside { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 0 0 auto; min-width: 0; }
.dsk-card {
  display: flex; flex-direction: column; gap: 12px; min-width: 0; padding: 14px 16px;
  border: 0.5px solid var(--dsk-border-1); border-radius: 12px; background: var(--dsk-bg-1);
}
.dsk-card-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsk-fg); }
.dsk-subhead { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsk-btn {
  appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 32px; padding: 4px 12px; border: 0.5px solid transparent; border-radius: 8px;
  background: transparent; color: var(--dsk-fg); font-family: inherit; font-size: 13px; line-height: 20px;
  font-weight: 500; text-align: center; cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.dsk-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.dsk-btn--primary { background: var(--dsk-brand-fill); color: var(--dsk-fg-on-brand); }
.dsk-btn--outline { border-color: var(--dsk-border-2); background: var(--dsk-bg-base); }
.dsk-btn--ghost { color: var(--dsk-fg-2); }
.dsk-btn--danger { color: var(--dsk-error); }
.dsk-btn--sm { min-height: 28px; padding: 3px 10px; border-radius: 7px; font-size: 12px; line-height: 18px; }
.dsk-btn-inner { display: inline-flex; align-items: center; gap: 6px; }
@media (hover: hover) {
  .dsk-btn--primary:hover:not(:disabled) { background: var(--dsk-brand-hover); }
  .dsk-btn--outline:hover:not(:disabled) { background: var(--dsk-hover); border-color: var(--dsk-border-3); }
  .dsk-btn--ghost:hover:not(:disabled),
  .dsk-btn--danger:hover:not(:disabled) { background: var(--dsk-hover); }
}
.dsk-btn:active:not(:disabled) { background: var(--dsk-active); }
.dsk-btn--primary:active:not(:disabled) { background: var(--dsk-brand-fill); }
.dsk-inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.dsk-action-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; min-width: 0; }
.dsk-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsk-field--full { grid-column: 1 / -1; }
.dsk-field-label { font-size: 12px; line-height: 17px; font-weight: 500; color: var(--dsk-fg-2); }
.dsk-input, .dsk-select, .dsk-textarea {
  width: 100%; min-width: 0; min-height: 32px; padding: 5px 8px;
  border: 0.5px solid var(--dsk-border-4); border-radius: 8px;
  background: var(--dsk-bg-base); color: var(--dsk-fg);
  font-family: inherit; font-size: 13px; line-height: 20px;
}
.dsk-textarea { min-height: 56px; resize: vertical; }
.dsk-select { padding-right: 24px; }
.dsk-input::placeholder, .dsk-textarea::placeholder { color: var(--dsk-fg-3); }
.dsk-input:disabled, .dsk-select:disabled, .dsk-textarea:disabled { opacity: 0.6; cursor: not-allowed; }
.dsk-input:focus, .dsk-select:focus, .dsk-textarea:focus { border-color: var(--dsk-brand); }
.dsk-input[aria-invalid='true'], .dsk-select[aria-invalid='true'], .dsk-textarea[aria-invalid='true'] { border-color: var(--dsk-error); }
.dsk-hint { margin: 0; font-size: 12px; line-height: 17px; color: var(--dsk-fg-2); }
.dsk-muted { color: var(--dsk-fg-2); }
.dsk-small { font-size: 11.5px; line-height: 17px; }
.dsk-field-error { margin: 0; font-size: 12px; line-height: 17px; color: var(--dsk-error); overflow-wrap: anywhere; }
.dsk-field-warn { margin: 0; font-size: 12px; line-height: 17px; color: var(--dsk-warn); overflow-wrap: anywhere; }
.dsk-break { overflow-wrap: anywhere; word-break: break-word; }
.dsk-code {
  padding: 1px 5px; border-radius: 4px; background: var(--dsk-bg-2); color: var(--dsk-fg);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace;
  font-size: 12px; line-height: 18px; overflow-wrap: anywhere; word-break: break-word;
}
.dsk-syntax { padding: 10px 14px; gap: 0; }
.dsk-syntax-details { min-width: 0; }
.dsk-syntax-summary { cursor: pointer; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsk-fg); }
.dsk-syntax-intro { margin: 7px 0 0; font-size: 12.5px; line-height: 19px; color: var(--dsk-fg-2); }
.dsk-syntax-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 6px 16px; margin: 9px 0 0; min-width: 0;
}
.dsk-syntax-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 7px; min-width: 0; font-size: 12px; line-height: 18px; }
.dsk-syntax-row > span { flex: 1 1 150px; min-width: 0; color: var(--dsk-fg-2); }
.dsk-syntax-more { margin: 9px 0 0; }
.dsk-switch {
  position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px;
  border: 0; border-radius: 999px; background: var(--dsk-switch-off); cursor: pointer;
  transition: background-color 120ms ease;
}
.dsk-switch[aria-checked='true'] { background: var(--dsk-brand); }
.dsk-switch:disabled { opacity: 0.5; cursor: not-allowed; }
.dsk-switch-thumb {
  display: block; width: 16px; height: 16px; border-radius: 50%;
  background: var(--dsk-switch-thumb); transition: transform 120ms ease;
}
.dsk-switch[aria-checked='true'] .dsk-switch-thumb { transform: translateX(16px); }
.dsk-switch[aria-checked='false'] .dsk-switch-thumb { background: var(--dsk-switch-thumb); }
.dsk-grid { display: grid; gap: 10px 12px; min-width: 0; }
.dsk-grid--two { grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
.dsk-grid--numbers { grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); }
.dsk-binding-grid { grid-template-columns: minmax(0, 1fr) minmax(120px, 160px); align-items: start; }
.dsk-binding-list { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dsk-binding {
  display: flex; flex-direction: column; gap: 9px; min-width: 0; padding: 10px 12px;
  border: 0.5px solid var(--dsk-border-2); border-radius: 10px;
}
.dsk-binding--invalid { border-color: var(--dsk-error); }
.dsk-binding-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.dsk-binding-index { font-size: 12px; line-height: 17px; font-weight: 600; color: var(--dsk-fg-2); }
.dsk-binding-status {
  display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0;
  padding-top: 8px; border-top: 0.5px solid var(--dsk-border-1);
  font-size: 12px; line-height: 18px; color: var(--dsk-fg-2);
}
.dsk-binding-status--error { color: var(--dsk-error); }
.dsk-binding-status-label { font-weight: 600; }
.dsk-empty {
  display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 12px 14px;
  border: 1px dashed var(--dsk-border-2); border-radius: 10px;
}
.dsk-empty-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsk-fg); }
.dsk-empty-body { margin: 0; max-width: 78ch; font-size: 12.5px; line-height: 19px; color: var(--dsk-fg-2); }
.dsk-empty-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
.dsk-badge {
  display: inline-flex; align-items: center; gap: 4px; min-height: 18px; padding: 0 6px;
  border: 0.5px solid var(--dsk-border-2); border-radius: 999px; background: transparent;
  color: var(--dsk-fg-2); font-size: 11px; line-height: 16px; font-weight: 500; white-space: nowrap;
}
.dsk-badge--brand { border-color: var(--dsk-brand); color: var(--dsk-brand); }
.dsk-badge--success { border-color: var(--dsk-success); color: var(--dsk-success); }
.dsk-badge--warn { border-color: var(--dsk-warn); color: var(--dsk-warn); }
.dsk-badge--error { border-color: var(--dsk-error); color: var(--dsk-error); }
.dsk-result-card {
  display: flex; flex-direction: column; gap: 12px; min-width: 0; padding: 12px 14px;
  border: 0.5px solid var(--dsk-border-1); border-radius: 12px; background: var(--dsk-bg-1);
}
.dsk-result-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; min-width: 0; }
.dsk-chips { display: flex; flex-wrap: wrap; gap: 5px 6px; min-width: 0; }
.dsk-chip {
  display: inline-flex; align-items: center; min-height: 20px; padding: 1px 7px;
  border: 0.5px solid var(--dsk-border-2); border-radius: 999px; background: var(--dsk-bg-base);
  color: var(--dsk-fg-2); font-size: 11.5px; line-height: 17px;
}
.dsk-kv { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.dsk-kv-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 6px; min-width: 0; font-size: 12px; line-height: 18px; }
.dsk-kv-label { flex: 0 0 auto; min-width: 74px; color: var(--dsk-fg-2); }
.dsk-result-block { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dsk-result-block-title { margin: 0; font-size: 12.5px; line-height: 19px; font-weight: 600; color: var(--dsk-fg); }
.dsk-results-split { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; min-width: 0; align-items: start; }
.dsk-candidate-groups { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dsk-unresolved-groups { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dsk-candidate-group { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dsk-candidate-group-title { margin: 0; font-size: 12px; line-height: 18px; font-weight: 600; color: var(--dsk-fg-2); }
.dsk-candidate-list { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; min-width: 0; }
.dsk-candidate {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px;
  min-width: 0; padding: 7px 9px; border: 0.5px solid var(--dsk-border-2); border-radius: 8px;
  background: var(--dsk-bg-base);
}
.dsk-candidate-main { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; flex: 1 1 200px; }
.dsk-candidate-value { color: var(--dsk-fg-2); }
.dsk-unresolved-group {
  display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 8px 10px;
  border: 0.5px solid var(--dsk-border-1); border-radius: 8px; background: var(--dsk-bg-2);
}
.dsk-unresolved-skill { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; }
.dsk-unresolved-list { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; min-width: 0; }
.dsk-unresolved-item { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 8px; min-width: 0; font-size: 12px; line-height: 18px; }
.dsk-unresolved-reason { color: var(--dsk-fg-2); overflow-wrap: anywhere; }
.dsk-warning-list { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; min-width: 0; }
.dsk-warning-item {
  display: flex; flex-direction: column; gap: 1px; min-width: 0; padding: 6px 8px;
  border: 0.5px solid var(--dsk-border-1); border-radius: 8px; background: var(--dsk-bg-2);
  font-size: 12px; line-height: 18px;
}
.dsk-warning-message { color: var(--dsk-fg-2); overflow-wrap: anywhere; }
.dsk-skill-list { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dsk-skill {
  display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 10px 12px;
  border: 0.5px solid var(--dsk-border-2); border-radius: 10px; background: var(--dsk-bg-1);
}
.dsk-skill--open { border-color: var(--dsk-brand); }
.dsk-skill-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; min-width: 0; }
.dsk-skill-title-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 7px; min-width: 0; flex: 1 1 200px; }
.dsk-skill-name { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsk-fg); overflow-wrap: anywhere; }
.dsk-skill-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-width: 0; }
.dsk-unresolved-count { font-size: 11.5px; line-height: 17px; font-weight: 600; color: var(--dsk-error); }
.dsk-skill-path { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; }
.dsk-preview {
  display: flex; flex-direction: column; gap: 10px; min-width: 0; margin-top: 4px; padding: 12px;
  border: 0.5px solid var(--dsk-border-2); border-radius: 10px; background: var(--dsk-bg-2);
}
.dsk-preview-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; min-width: 0; }
.dsk-preview-title-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 7px; min-width: 0; flex: 1 1 200px; }
.dsk-preview-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsk-fg); }
.dsk-preview-name { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsk-fg-2); overflow-wrap: anywhere; }
.dsk-preview-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
.dsk-preview-state { display: flex; align-items: center; gap: 8px; padding: 6px 0; color: var(--dsk-fg-2); font-size: 12.5px; line-height: 19px; }
.dsk-preview-block { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsk-preview-block-title { margin: 0; font-size: 12px; line-height: 18px; font-weight: 600; color: var(--dsk-fg-2); }
.dsk-preview-text {
  padding: 8px 10px; border: 0.5px solid var(--dsk-border-1); border-radius: 8px;
  background: var(--dsk-bg-1); color: var(--dsk-fg); font-size: 12.5px; line-height: 19px;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.dsk-pre {
  margin: 0; padding: 10px 12px; max-height: 420px; overflow: auto; tab-size: 2;
  border: 0.5px solid var(--dsk-border-1); border-radius: 8px; background: var(--dsk-bg-1);
  color: var(--dsk-fg); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace;
  font-size: 12px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word;
}
.dsk-tokens { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dsk-token {
  display: flex; flex-direction: column; gap: 5px; min-width: 0; padding: 8px 10px;
  border: 0.5px solid var(--dsk-border-1); border-radius: 8px; background: var(--dsk-bg-1);
}
.dsk-token .dsk-code { background: var(--dsk-bg-2); }
.dsk-token--error { border-color: var(--dsk-error); }
.dsk-token--warn { border-color: var(--dsk-warn); }
.dsk-token-main { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 6px; min-width: 0; }
.dsk-token-result { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 8px; min-width: 0; }
.dsk-token-error-text { color: var(--dsk-error); }
.dsk-footer {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px;
  min-width: 0; padding-top: 12px; border-top: 0.5px solid var(--dsk-border-1);
}
.dsk-statecard { align-items: flex-start; gap: 8px; }
.dsk-statecard-title { margin: 0; font-size: 14px; line-height: 22px; font-weight: 600; color: var(--dsk-fg); }
.dsk-statecard-body { margin: 0; max-width: 76ch; font-size: 12.5px; line-height: 19px; color: var(--dsk-fg-2); }
.dsk-state-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dsk-spinner {
  display: inline-block; flex: none; width: 14px; height: 14px; border-radius: 50%;
  border: 2px solid var(--dsk-border-3); border-top-color: var(--dsk-brand);
  animation: dsk-spin 0.8s linear infinite;
}
.dsk-btn .dsk-spinner { border-color: currentColor; border-top-color: transparent; opacity: 0.8; }
@keyframes dsk-spin { to { transform: rotate(360deg); } }
@media (max-width: 520px) {
  .dsk-root { gap: 16px; padding-bottom: 20px; }
  .dsk-card { padding: 12px; }
  .dsk-binding-grid { grid-template-columns: minmax(0, 1fr); }
  .dsk-header-top { flex-direction: column; align-items: stretch; }
  /* In a column flex container the desktop flex-basis would become height. */
  .dsk-header-copy { flex: 0 0 auto; }
  .dsk-header-toggle { padding-top: 0; }
  .dsk-header-bar { align-items: flex-start; }
  .dsk-header-bar .dsk-inline-actions { width: 100%; justify-content: flex-end; }
  .dsk-footer .dsk-inline-actions { width: 100%; justify-content: flex-end; }
  .dsk-btn { min-height: 34px; }
  .dsk-btn--sm { min-height: 30px; }
  .dsk-kv-label { min-width: 0; }
}
@media (pointer: coarse) {
  .dsk-input, .dsk-select, .dsk-textarea { font-size: 16px; }
}
@media (prefers-reduced-motion: reduce) {
  .dsk-spinner { animation: none; }
  .dsk-btn, .dsk-switch, .dsk-switch-thumb { transition: none; }
}
`;

    // ── small value helpers ───────────────────────────────────────────────
    let rowKeySeq = 0;
    function nextRowKey() {
      rowKeySeq += 1;
      return 'r' + rowKeySeq;
    }

    let fallbackIdSeq = 0;
    const useSafeId = typeof React.useId === 'function'
      ? React.useId
      : function useFallbackId() {
          const ref = React.useRef(null);
          if (ref.current === null) {
            fallbackIdSeq += 1;
            ref.current = 'dsk-' + fallbackIdSeq;
          }
          return ref.current;
        };

    function isRecord(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function textOf(value, fallback) {
      if (typeof value === 'string') return value;
      return fallback === undefined ? '' : fallback;
    }

    function boolOf(value, fallback) {
      return typeof value === 'boolean' ? value : fallback;
    }

    function numOf(value, fallback) {
      return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    }

    function stringArrayOf(value) {
      if (!Array.isArray(value)) return [];
      const result = [];
      for (const item of value) {
        if (typeof item === 'string') result.push(item);
      }
      return result;
    }

    function parseIntText(value) {
      const raw = String(value === undefined || value === null ? '' : value).trim();
      if (!/^[+-]?\d+$/.test(raw)) return null;
      const parsed = Number(raw);
      return Number.isSafeInteger(parsed) ? parsed : null;
    }

    /** Lenient numeric read used for draft payloads and dirty comparison. */
    function numberFromText(value) {
      const raw = String(value === undefined || value === null ? '' : value).trim();
      if (raw === '') return NaN;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : NaN;
    }

    /** One list entry per line; surrounding whitespace is ignored. */
    function parseLines(value) {
      return String(value === undefined || value === null ? '' : value)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    }

    function clampInt(value, range, fallback) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
      return Math.min(range[1], Math.max(range[0], Math.round(value)));
    }

    function isValidBindingName(name) {
      return typeof name === 'string'
        && name.length > 0
        && name.length <= LIMITS.bindingName
        && BINDING_NAME_RE.test(name);
    }

    function isBlankBinding(row) {
      if (!isRecord(row)) return true;
      return textOf(row.name).trim() === ''
        && textOf(row.value).trim() === ''
        && textOf(row.description).trim() === ''
        && textOf(row.argsText).trim() === '';
    }

    function countNonBlankBindings(bindings) {
      let count = 0;
      for (const row of bindings || []) {
        if (!isBlankBinding(row)) count += 1;
      }
      return count;
    }

    // ── config <-> draft edit model ───────────────────────────────────────
    function payloadOfBinding(raw) {
      const kind = BINDING_KINDS.includes(raw.kind) ? raw.kind : 'text';
      const rawValue = textOf(raw.value);
      const rawArgs = Array.isArray(raw.args) ? raw.args : parseLines(raw.argsText);
      return {
        name: textOf(raw.name).trim(),
        kind,
        value: kind === 'text' ? rawValue : rawValue.trim(),
        args: kind === 'probe' ? stringArrayOf(rawArgs).map((arg) => arg.trim()).filter((arg) => arg.length > 0) : [],
        description: textOf(raw.description).trim(),
      };
    }

    function payloadOfEditBinding(row) {
      return payloadOfBinding({
        name: row.name,
        kind: row.kind,
        value: row.value,
        args: parseLines(row.argsText),
        description: row.description,
      });
    }

    function configToPayload(config) {
      return {
        enabled: config.enabled === true,
        includeDefaultRoots: config.includeDefaultRoots === true,
        customSkillDirs: stringArrayOf(config.customSkillDirs),
        bindings: (Array.isArray(config.bindings) ? config.bindings : [])
          .filter(isRecord)
          .map(payloadOfBinding)
          .filter((binding) => binding.name.length > 0),
        scanTools: stringArrayOf(config.scanTools),
        scanRoots: stringArrayOf(config.scanRoots),
        scanDepth: config.scanDepth,
        scanMaxEntries: config.scanMaxEntries,
        scanTimeoutMs: config.scanTimeoutMs,
        probeTimeoutMs: config.probeTimeoutMs,
        cacheTtlMs: config.cacheTtlMs,
        unresolvedMode: config.unresolvedMode === 'empty' ? 'empty' : 'keep',
      };
    }

    function normalizeAccepted(raw) {
      const source = isRecord(raw) ? raw : {};
      const bindings = [];
      if (Array.isArray(source.bindings)) {
        for (const item of source.bindings) {
          if (!isRecord(item)) continue;
          const name = textOf(item.name).trim();
          if (name.length === 0) continue;
          const kind = BINDING_KINDS.includes(item.kind) ? item.kind : 'text';
          bindings.push({
            name,
            kind,
            value: textOf(item.value),
            args: stringArrayOf(item.args),
            description: textOf(item.description),
          });
        }
      }
      return {
        enabled: boolOf(source.enabled, DEFAULT_CONFIG.enabled),
        includeDefaultRoots: boolOf(source.includeDefaultRoots, DEFAULT_CONFIG.includeDefaultRoots),
        customSkillDirs: stringArrayOf(source.customSkillDirs),
        bindings,
        scanTools: Array.isArray(source.scanTools) ? stringArrayOf(source.scanTools) : DEFAULT_SCAN_TOOLS.slice(),
        scanRoots: stringArrayOf(source.scanRoots),
        scanDepth: numOf(source.scanDepth, DEFAULT_CONFIG.scanDepth),
        scanMaxEntries: numOf(source.scanMaxEntries, DEFAULT_CONFIG.scanMaxEntries),
        scanTimeoutMs: numOf(source.scanTimeoutMs, DEFAULT_CONFIG.scanTimeoutMs),
        probeTimeoutMs: numOf(source.probeTimeoutMs, DEFAULT_CONFIG.probeTimeoutMs),
        cacheTtlMs: numOf(source.cacheTtlMs, DEFAULT_CONFIG.cacheTtlMs),
        unresolvedMode: source.unresolvedMode === 'empty' ? 'empty' : 'keep',
      };
    }

    /** Fresh draft edit model from an accepted EffectiveConfig. */
    function editFromAccepted(config) {
      const normalized = normalizeAccepted(config);
      return {
        enabled: normalized.enabled,
        includeDefaultRoots: normalized.includeDefaultRoots,
        customSkillDirsText: normalized.customSkillDirs.join('\n'),
        bindings: normalized.bindings.map((binding) => ({
          key: nextRowKey(),
          name: binding.name,
          kind: binding.kind,
          value: binding.value,
          argsText: binding.args.join('\n'),
          description: binding.description,
        })),
        scanToolsText: normalized.scanTools.join('\n'),
        scanRootsText: normalized.scanRoots.join('\n'),
        scanDepthText: String(normalized.scanDepth),
        scanMaxEntriesText: String(normalized.scanMaxEntries),
        scanTimeoutMsText: String(normalized.scanTimeoutMs),
        probeTimeoutMsText: String(normalized.probeTimeoutMs),
        cacheTtlMsText: String(normalized.cacheTtlMs),
        unresolvedMode: normalized.unresolvedMode,
      };
    }

    /** Draft payload: exactly the shapes an atomic `set` should persist. */
    function payloadFromEdit(draft) {
      if (!draft) return null;
      return {
        enabled: draft.enabled === true,
        includeDefaultRoots: draft.includeDefaultRoots === true,
        customSkillDirs: parseLines(draft.customSkillDirsText),
        bindings: draft.bindings.filter((row) => !isBlankBinding(row)).map(payloadOfEditBinding),
        scanTools: parseLines(draft.scanToolsText),
        scanRoots: parseLines(draft.scanRootsText),
        scanDepth: numberFromText(draft.scanDepthText),
        scanMaxEntries: numberFromText(draft.scanMaxEntriesText),
        scanTimeoutMs: numberFromText(draft.scanTimeoutMsText),
        probeTimeoutMs: numberFromText(draft.probeTimeoutMsText),
        cacheTtlMs: numberFromText(draft.cacheTtlMsText),
        unresolvedMode: draft.unresolvedMode === 'empty' ? 'empty' : 'keep',
      };
    }

    function draftKeyOf(draft) {
      return JSON.stringify(payloadFromEdit(draft));
    }

    function acceptedKeyOf(config) {
      return JSON.stringify(configToPayload(normalizeAccepted(config)));
    }

    /** Scan/preview options: the full draft, with invalid numbers falling back safely. */
    function buildOptions(draft, fallbackConfig) {
      const payload = payloadFromEdit(draft);
      const fallback = normalizeAccepted(fallbackConfig);
      if (!payload) return null;
      return {
        ...payload,
        scanDepth: clampInt(payload.scanDepth, LIMITS.scanDepth, fallback.scanDepth),
        scanMaxEntries: clampInt(payload.scanMaxEntries, LIMITS.scanMaxEntries, fallback.scanMaxEntries),
        scanTimeoutMs: clampInt(payload.scanTimeoutMs, LIMITS.scanTimeoutMs, fallback.scanTimeoutMs),
        probeTimeoutMs: clampInt(payload.probeTimeoutMs, LIMITS.probeTimeoutMs, fallback.probeTimeoutMs),
        cacheTtlMs: clampInt(payload.cacheTtlMs, LIMITS.cacheTtlMs, fallback.cacheTtlMs),
      };
    }

    function optionsKeyOf(options) {
      return options === null || options === undefined ? '' : JSON.stringify(options);
    }

    /** Preview freshness includes the scanned workspace, not just option values. */
    function previewKeyOf(optionsKey, cwd) {
      return String(optionsKey || '') + '|cwd=' + (typeof cwd === 'string' ? cwd : '');
    }

    /** Atomic `set` operations for every editable field, in schema order. */
    function buildOps(draft) {
      const payload = payloadFromEdit(draft);
      return [
        { op: 'set', path: ['enabled'], value: payload.enabled },
        { op: 'set', path: ['includeDefaultRoots'], value: payload.includeDefaultRoots },
        { op: 'set', path: ['customSkillDirs'], value: payload.customSkillDirs },
        { op: 'set', path: ['bindings'], value: payload.bindings },
        { op: 'set', path: ['scanTools'], value: payload.scanTools },
        { op: 'set', path: ['scanRoots'], value: payload.scanRoots },
        { op: 'set', path: ['scanDepth'], value: Math.round(payload.scanDepth) },
        { op: 'set', path: ['scanMaxEntries'], value: Math.round(payload.scanMaxEntries) },
        { op: 'set', path: ['scanTimeoutMs'], value: Math.round(payload.scanTimeoutMs) },
        { op: 'set', path: ['probeTimeoutMs'], value: Math.round(payload.probeTimeoutMs) },
        { op: 'set', path: ['cacheTtlMs'], value: Math.round(payload.cacheTtlMs) },
        { op: 'set', path: ['unresolvedMode'], value: payload.unresolvedMode },
      ];
    }

    // ── client validation ─────────────────────────────────────────────────
    /**
     * Validate the draft. Row errors block saving; built-in-name collisions are
     * warnings only. Empty text is blocked too (the editor asks for a non-empty
     * value on every kind), while blank rows are ignored.
     *
     * @returns {{ rowResults: Array<{errors: object, warnings: object}>, fieldErrors: object, count: number }}
     */
    function validateDraft(draft, t) {
      const rowResults = [];
      const fieldErrors = {};
      const seenNames = new Set();
      let nonBlankCount = 0;

      for (const row of draft.bindings) {
        const errors = {};
        const warnings = {};
        if (!isBlankBinding(row)) {
          nonBlankCount += 1;
          const name = row.name.trim();
          if (name.length === 0) errors.name = t('errNameRequired');
          else if (name.length > LIMITS.bindingName) errors.name = t('errNameLength');
          else if (!BINDING_NAME_RE.test(name)) errors.name = t('errNameInvalid');
          else if (seenNames.has(name)) errors.name = t('errNameDuplicate');
          if (name.length > 0 && errors.name === undefined) seenNames.add(name);

          if (row.value.trim().length === 0) errors.value = t('errValueRequired');
          else if (row.value.length > LIMITS.bindingValue) errors.value = t('errValueTooLong');

          if (row.kind === 'probe') {
            const args = parseLines(row.argsText);
            if (args.length > LIMITS.bindingArgs) {
              errors.args = t('errArgsTooMany');
            } else {
              const tooLongAt = args.findIndex((arg) => arg.length > LIMITS.bindingArg);
              if (tooLongAt !== -1) errors.args = t('errArgTooLong', { n: tooLongAt + 1 });
            }
          }

          if (row.description.length > LIMITS.bindingDescription) {
            errors.description = t('errDescriptionTooLong');
          }
          if (name.length > 0 && BUILTIN_NAMES.includes(name)) {
            warnings.name = t('warnBuiltin', { name });
          }
        }
        rowResults.push({ errors, warnings });
      }

      if (nonBlankCount > LIMITS.bindings) fieldErrors.bindings = t('errTooManyBindings');

      for (const [field, textField, maxItems, tooManyKey] of LIST_FIELDS) {
        const items = parseLines(draft[textField]);
        if (items.length > maxItems) fieldErrors[field] = t(tooManyKey);
        else if (items.some((item) => item.length > LIMITS.directory)) fieldErrors[field] = t('errListEntryTooLong');
      }

      for (const [field, textField, range] of NUMERIC_FIELDS) {
        const parsed = parseIntText(draft[textField]);
        if (parsed === null || parsed < range[0] || parsed > range[1]) {
          fieldErrors[field] = t('errNumberInvalid', { min: range[0], max: range[1] });
        }
      }

      let count = Object.keys(fieldErrors).length;
      for (const result of rowResults) count += Object.keys(result.errors).length;
      return { rowResults, fieldErrors, count };
    }

    // ── presentation helpers for scan / preview data ──────────────────────
    function candidateSourceLabel(candidate, t) {
      if (candidate.source === 'path') return t('candidateSourcePath');
      if (candidate.source === 'scan') return t('candidateSourceScan');
      if (candidate.source === 'inline') return t('candidateSourceInline');
      if (candidate.source === 'env') return t('candidateSourceEnv');
      return t('candidateSourceUnknown');
    }

    function skillSourceLabel(source, t) {
      if (source === 'project-dsh') return t('sourceProjectDsh');
      if (source === 'project-agents') return t('sourceProjectAgents');
      if (source === 'custom') return t('sourceCustom');
      if (source === 'user-dsh') return t('sourceUserDsh');
      if (source === 'user-agents') return t('sourceUserAgents');
      return source || t('candidateSourceUnknown');
    }

    function tokenSourceLabel(source, t) {
      if (source === 'binding') return t('sourceBinding');
      if (source === 'path') return t('sourcePath');
      if (source === 'scan') return t('sourceScan');
      if (source === 'env') return t('sourceEnv');
      if (source === 'builtin') return t('sourceBuiltin');
      if (source === 'probe') return t('sourceProbe');
      if (source === 'tool') return t('sourceTool');
      return source;
    }

    function tokenFieldLabel(field, t) {
      if (field === 'description') return t('previewFieldDescription');
      if (field === 'whenToUse') return t('previewFieldWhenToUse');
      if (field === 'content') return t('previewFieldContent');
      return field || '';
    }

    /**
     * Compare one draft binding row against the last scan's BindingStatus entry.
     * A status is only applied when the scanned binding still matches the row.
     */
    function scannedBindingStatus(row, scanResult, t) {
      if (!scanResult || isBlankBinding(row)) return null;
      const name = row.name.trim();
      if (name.length === 0) return null;
      const found = (scanResult.bindings || []).find((item) => textOf(item.name).trim() === name);
      if (!found) return { state: 'unchecked' };
      const kind = BINDING_KINDS.includes(found.kind) ? found.kind : 'text';
      const value = kind === 'text' ? textOf(found.value) : textOf(found.value).trim();
      const args = kind === 'probe'
        ? stringArrayOf(found.args).map((arg) => arg.trim()).filter((arg) => arg.length > 0)
        : [];
      const payload = payloadOfEditBinding(row);
      if (payload.kind !== kind || payload.value !== value || JSON.stringify(payload.args) !== JSON.stringify(args)) {
        return { state: 'stale' };
      }
      if (found.resolved === true) {
        return {
          state: 'ok',
          resolvedValue: textOf(found.resolvedValue),
          source: textOf(found.source),
        };
      }
      return { state: 'error', message: textOf(found.error) || t('bindingStatusUnresolved') };
    }

    /** What the Add button on a candidate should offer for the current draft. */
    function candidateAddState(candidate, bindings) {
      const name = textOf(candidate.name).trim();
      const kind = BINDING_KINDS.includes(candidate.kind) ? candidate.kind : 'text';
      const value = textOf(candidate.value);
      if (!isValidBindingName(name)) return { state: 'invalid' };
      const existing = (bindings || []).find((row) => textOf(row.name).trim() === name);
      if (existing) {
        const payload = payloadOfEditBinding(existing);
        if (payload.kind === kind && payload.value === (kind === 'text' ? value : value.trim())) {
          return { state: 'added' };
        }
        return { state: 'replace' };
      }
      return { state: 'add' };
    }

    /** Unresolved references grouped by the skill that uses them. */
    function groupUnresolved(scanResult) {
      const groups = new Map();
      const unresolved = Array.isArray(scanResult.unresolved) ? scanResult.unresolved : [];
      for (const item of unresolved) {
        if (!isRecord(item)) continue;
        const expr = textOf(item.expr);
        const reason = textOf(item.reason);
        const usedBy = stringArrayOf(item.usedBy).filter((name) => name.length > 0);
        const skills = usedBy.length > 0 ? usedBy : [''];
        for (const skill of skills) {
          if (!groups.has(skill)) groups.set(skill, []);
          groups.get(skill).push({ expr, reason });
        }
      }
      const discovery = (scanResult.skills || []).map((skill) => textOf(skill.name));
      const ordered = discovery.filter((name) => groups.has(name));
      for (const name of groups.keys()) {
        if (name !== '' && !ordered.includes(name)) ordered.push(name);
      }
      if (groups.has('')) ordered.push('');
      return ordered.map((name) => ({ name, items: groups.get(name) }));
    }

    // ── RPC transport ─────────────────────────────────────────────────────
    class RpcError extends Error {
      constructor(code, message, extra) {
        super(message || 'RPC failed');
        this.name = 'RpcError';
        this.code = code;
        this.status = extra && typeof extra.status === 'number' ? extra.status : undefined;
        this.serverMessage = extra && typeof extra.serverMessage === 'string' ? extra.serverMessage : '';
      }
    }

    function unexpectedResponseError() {
      const error = new Error('Unexpected response from the Host');
      error.code = 'bad_envelope';
      return error;
    }

    /**
     * Resolve the RPC URL against `document.baseURI` as a directory: strip
     * query/hash, ensure a trailing slash, then resolve the relative route.
     * Handles `dsh-app://app/`, reverse-proxy prefixes, and ordinary origins.
     */
    function resolveRpcUrl() {
      let base = '';
      try {
        if (typeof document !== 'undefined' && typeof document.baseURI === 'string') base = document.baseURI;
      } catch { /* fall through */ }
      if (base === '' && typeof window !== 'undefined' && window.location && typeof window.location.href === 'string') {
        base = window.location.href;
      }
      try {
        const directory = new URL(base || 'http://localhost/');
        directory.search = '';
        directory.hash = '';
        if (!directory.pathname.endsWith('/')) directory.pathname += '/';
        return new URL(RPC_PATH, directory).toString();
      } catch {
        return '/' + RPC_PATH;
      }
    }

    async function postRpc(action, payload) {
      const body = JSON.stringify({ action, ...(isRecord(payload) ? payload : {}) });
      let response;
      try {
        response = await fetch(resolveRpcUrl(), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body,
        });
      } catch (error) {
        throw new RpcError('network', 'Could not reach the Dynamic skills service.', { cause: error });
      }

      let raw = '';
      try {
        raw = await response.text();
      } catch {
        raw = '';
      }
      let data = null;
      if (raw.length > 0) {
        try {
          data = JSON.parse(raw);
        } catch {
          data = null;
        }
      }

      if (response.ok && isRecord(data) && data.ok === true) return data.result;
      if (isRecord(data) && data.ok === false && isRecord(data.error)) {
        const code = textOf(data.error.code) || 'server_error';
        const serverMessage = textOf(data.error.message);
        throw new RpcError(code, serverMessage || 'The request failed.', {
          status: response.status,
          serverMessage,
        });
      }
      if (response.status === 401 || response.status === 403) {
        throw new RpcError('unauthorized', 'Authentication required.', { status: response.status });
      }
      if (response.status === 404) {
        throw new RpcError('route_missing', 'The service route is not available.', { status: response.status });
      }
      if (response.ok) throw unexpectedResponseError();
      throw new RpcError('http_error', 'The request failed (HTTP ' + response.status + ').', {
        status: response.status,
      });
    }

    /** Turn a transport / Host error into a short, readable, localized sentence. */
    function rpcErrorText(error, t) {
      if (!isRecord(error) && !(error instanceof Error)) return t('errorUnexpected');
      const code = typeof error.code === 'string' ? error.code : '';
      if (code === 'network') return t('errorNetwork');
      if (code === 'unauthorized') return t('errorUnauthorized');
      if (code === 'route_missing') return t('errorRouteMissing');
      if (code === 'bad_envelope') return t('errorBadEnvelope');
      const server = typeof error.serverMessage === 'string' ? error.serverMessage.trim() : '';
      if (server.length > 0) return t('errorServer', { detail: server.slice(0, 400) });
      if (typeof error.status === 'number' && error.status > 0 && (code === 'http_error' || code === 'server_error')) {
        return t('errorHttp', { status: error.status });
      }
      if (error instanceof Error && error.message) return t('errorServer', { detail: error.message.slice(0, 400) });
      return t('errorUnexpected');
    }

    function readReadyFormSnapshot(form) {
      try {
        if (form && typeof form.getSnapshot === 'function') {
          const snapshot = form.getSnapshot();
          if (isRecord(snapshot) && snapshot.status === 'ready' && isRecord(snapshot.value)) return snapshot;
        }
      } catch { /* ignore */ }
      return null;
    }

    // ── response sanitizers (the page never trusts the wire blindly) ──────
    function sanitizeScanResult(raw) {
      if (!isRecord(raw)) return null;
      const bindings = (Array.isArray(raw.bindings) ? raw.bindings : []).filter(isRecord).map((item) => ({
        name: textOf(item.name),
        kind: textOf(item.kind),
        value: textOf(item.value),
        args: stringArrayOf(item.args),
        description: textOf(item.description),
        resolved: item.resolved === true,
        resolvedValue: typeof item.resolvedValue === 'string' ? item.resolvedValue : undefined,
        source: textOf(item.source),
        error: typeof item.error === 'string' ? item.error : undefined,
      }));
      const candidates = (Array.isArray(raw.candidates) ? raw.candidates : []).filter(isRecord).map((item) => ({
        name: textOf(item.name),
        kind: textOf(item.kind),
        value: textOf(item.value),
        source: textOf(item.source),
        detail: typeof item.detail === 'string' ? item.detail : undefined,
      }));
      const skills = (Array.isArray(raw.skills) ? raw.skills : []).filter(isRecord).map((item) => ({
        name: textOf(item.name),
        path: textOf(item.path),
        directory: textOf(item.directory),
        source: textOf(item.source),
        rank: numOf(item.rank, 0),
        description: textOf(item.description),
        dynamic: item.dynamic === true,
        tokens: (Array.isArray(item.tokens) ? item.tokens : []).filter(isRecord),
        unresolvedCount: numOf(item.unresolvedCount, 0),
        error: typeof item.error === 'string' ? item.error : undefined,
      }));
      const unresolved = (Array.isArray(raw.unresolved) ? raw.unresolved : []).filter(isRecord).map((item) => ({
        expr: textOf(item.expr),
        reason: textOf(item.reason),
        usedBy: stringArrayOf(item.usedBy),
      }));
      const warnings = (Array.isArray(raw.warnings) ? raw.warnings : []).filter(isRecord).map((item) => ({
        path: textOf(item.path),
        message: textOf(item.message),
      }));
      const environment = isRecord(raw.environment) ? {
        platform: textOf(raw.environment.platform),
        arch: textOf(raw.environment.arch),
        hostname: textOf(raw.environment.hostname),
        node: textOf(raw.environment.node),
        home: textOf(raw.environment.home),
        dshHome: textOf(raw.environment.dshHome),
      } : {};
      const scan = isRecord(raw.scan) ? {
        tools: numOf(raw.scan.tools, 0),
        roots: numOf(raw.scan.roots, 0),
        timedOut: raw.scan.timedOut === true,
      } : { tools: 0, roots: 0, timedOut: false };
      return {
        cwd: textOf(raw.cwd),
        projectRoot: textOf(raw.projectRoot),
        durationMs: numOf(raw.durationMs, 0),
        bindings,
        candidates,
        skills,
        unresolved,
        warnings,
        environment,
        scan,
      };
    }

    function sanitizePreviewResult(raw) {
      if (!isRecord(raw)) return null;
      return {
        name: textOf(raw.name),
        path: textOf(raw.path),
        directory: textOf(raw.directory),
        description: textOf(raw.description),
        whenToUse: typeof raw.whenToUse === 'string' ? raw.whenToUse : undefined,
        content: textOf(raw.content),
        dynamic: raw.dynamic === true || raw.template === true,
        template: raw.template === true,
        tokens: (Array.isArray(raw.tokens) ? raw.tokens : []).filter(isRecord),
        unresolved: (Array.isArray(raw.unresolved) ? raw.unresolved : []).filter(isRecord),
        durationMs: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? raw.durationMs : undefined,
      };
    }

    // ── presentational components (stateless) ─────────────────────────────
    /**
     * Original navigation glyph: a pair of template braces framing a spark.
     * `size` is the requested square edge; `active` strengthens the spark.
     */
    function DynamicSkillsIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 18;
      const active = Boolean(props && props.active);
      const strokeWidth = active ? 1.7 : 1.5;
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block' },
      },
        h('path', {
          d: 'M9.1 5.2c-2.1 0-3.2 1.1-3.2 2.9v1.4c0 .9-.5 1.6-1.5 1.9.9.3 1.5 1 1.5 1.9v1.5c0 1.8 1.1 2.9 3.2 2.9',
          stroke: 'currentColor',
          strokeWidth,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M14.9 5.2c2.1 0 3.2 1.1 3.2 2.9v1.4c0 .9.5 1.6 1.5 1.9-.9.3-1.5 1-1.5 1.9v1.5c0 1.8-1.1 2.9-3.2 2.9',
          stroke: 'currentColor',
          strokeWidth,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M12 8.1l.95 2.35L15.3 11.4l-2.35.95L12 14.7l-.95-2.35L8.7 11.4l2.35-.95z',
          fill: 'currentColor',
          opacity: active ? 1 : 0.75,
        })
      );
    }

    function Spinner() {
      return h('span', { className: 'dsk-spinner', 'aria-hidden': 'true' });
    }

    function badge(text, tone) {
      const toneClass = tone && tone !== 'neutral' ? ' dsk-badge--' + tone : '';
      return h('span', { className: 'dsk-badge' + toneClass }, text);
    }

    function Switch(props) {
      const { id, checked, onChange, disabled, labelledBy } = props;
      const on = checked === true;
      return h('button', {
        type: 'button',
        id,
        role: 'switch',
        'aria-checked': on,
        'aria-labelledby': labelledBy,
        className: 'dsk-switch',
        disabled: disabled === true,
        onClick: () => {
          if (!disabled && typeof onChange === 'function') onChange(!on);
        },
      }, h('span', { className: 'dsk-switch-thumb', 'aria-hidden': 'true' }));
    }

    function Section(props) {
      const { id, title, description, aside } = props;
      const children = Array.isArray(props.children)
        ? props.children
        : (props.children === undefined ? [] : [props.children]);
      return h('section', { className: 'dsk-section', 'aria-labelledby': id },
        h('div', { className: 'dsk-section-head' },
          h('div', { className: 'dsk-section-heading' },
            h('h3', { id, className: 'dsk-section-title' }, title),
            description ? h('p', { className: 'dsk-section-desc' }, description) : null
          ),
          aside ? h('div', { className: 'dsk-section-aside' }, aside) : null
        ),
        ...children
      );
    }

    function tokenRawText(token) {
      const raw = textOf(token.raw);
      if (raw.length > 0) return raw;
      const expr = textOf(token.expr);
      return expr.length > 0 ? '{{' + expr + '}}' : '';
    }

    function displayExprText(expr) {
      const text = textOf(expr);
      if (text.length === 0) return '—';
      return text.startsWith('{{') ? text : '{{' + text + '}}';
    }

    // ── binding row ───────────────────────────────────────────────────────
    function renderBindingStatus(t, status) {
      if (!status) return null;
      if (status.state === 'ok') {
        return h('div', { className: 'dsk-binding-status' },
          h('span', { className: 'dsk-status-dot dsk-status-dot--success', 'aria-hidden': 'true' }),
          h('span', { className: 'dsk-binding-status-label' }, t('bindingStatusResolved')),
          status.resolvedValue ? h('code', { className: 'dsk-code dsk-break' }, status.resolvedValue) : null,
          status.source ? h('span', { className: 'dsk-muted dsk-small' }, t('sourceVia', { source: tokenSourceLabel(status.source, t) })) : null
        );
      }
      if (status.state === 'error') {
        return h('div', { className: 'dsk-binding-status dsk-binding-status--error' },
          h('span', { className: 'dsk-status-dot dsk-status-dot--error', 'aria-hidden': 'true' }),
          h('span', { className: 'dsk-binding-status-label' }, t('bindingStatusUnresolved')),
          h('span', { className: 'dsk-small dsk-break' }, status.message || t('tokenUnresolvedReason'))
        );
      }
      if (status.state === 'stale') {
        return h('div', { className: 'dsk-binding-status' },
          h('span', { className: 'dsk-muted dsk-small' }, t('bindingStatusChanged'))
        );
      }
      return h('div', { className: 'dsk-binding-status' },
        h('span', { className: 'dsk-muted dsk-small' }, t('bindingStatusNotScanned'))
      );
    }

    function BindingRow(props) {
      const { t, uid, row, index, result, editable, status, onChange, onRemove } = props;
      const errors = result && result.errors ? result.errors : {};
      const warnings = result && result.warnings ? result.warnings : {};
      const base = uid + '-binding-' + row.key;
      const nameId = base + '-name';
      const kindId = base + '-kind';
      const valueId = base + '-value';
      const argsId = base + '-args';
      const descriptionId = base + '-description';
      const nameErrorId = base + '-name-error';
      const nameWarnId = base + '-name-warn';
      const valueErrorId = base + '-value-error';
      const argsHintId = base + '-args-hint';
      const argsErrorId = base + '-args-error';
      const descriptionErrorId = base + '-description-error';
      const describedBy = (...ids) => {
        const list = ids.filter(Boolean);
        return list.length > 0 ? list.join(' ') : undefined;
      };
      const label = row.name.trim() || ('#' + (index + 1));
      const hasErrors = Object.keys(errors).length > 0;
      const kindLabelKey = KIND_LABEL_KEYS[row.kind] || 'kindText';
      const valuePlaceholderKey = VALUE_PLACEHOLDER_KEYS[row.kind] || 'valuePlaceholderTool';
      const valuePlaceholder = t(valuePlaceholderKey);
      const disabled = !editable;

      return h('div', {
        className: 'dsk-binding' + (hasErrors ? ' dsk-binding--invalid' : ''),
        role: 'group',
        'aria-label': t('bindingRowLabel', { n: index + 1 }),
      },
        h('div', { className: 'dsk-binding-head' },
          h('span', { className: 'dsk-binding-index' }, t('bindingRowLabel', { n: index + 1 })),
          h('button', {
            type: 'button',
            className: 'dsk-btn dsk-btn--ghost dsk-btn--sm dsk-btn--danger',
            disabled,
            onClick: onRemove,
            'aria-label': t('removeBindingAria', { name: label }),
          }, t('removeBinding'))
        ),
        h('div', { className: 'dsk-grid dsk-binding-grid' },
          h('div', { className: 'dsk-field' },
            h('label', { className: 'dsk-field-label', htmlFor: nameId }, t('bindingName')),
            h('input', {
              id: nameId,
              className: 'dsk-input',
              type: 'text',
              value: row.name,
              placeholder: t('bindingNamePlaceholder'),
              maxLength: LIMITS.bindingName,
              spellCheck: false,
              autoComplete: 'off',
              autoCapitalize: 'off',
              disabled,
              'aria-invalid': errors.name ? 'true' : undefined,
              'aria-describedby': describedBy(errors.name && nameErrorId, warnings.name && nameWarnId),
              onChange: (event) => onChange({ name: event.target.value }),
            }),
            errors.name ? h('p', { id: nameErrorId, className: 'dsk-field-error' }, errors.name) : null,
            warnings.name ? h('p', { id: nameWarnId, className: 'dsk-field-warn' }, warnings.name) : null
          ),
          h('div', { className: 'dsk-field' },
            h('label', { className: 'dsk-field-label', htmlFor: kindId }, t('bindingKind')),
            h('select', {
              id: kindId,
              className: 'dsk-select',
              value: row.kind,
              disabled,
              onChange: (event) => onChange({ kind: event.target.value }),
            }, BINDING_KINDS.map((kind) => h('option', { key: kind, value: kind }, t(KIND_LABEL_KEYS[kind] || 'kindText'))))
          ),
          h('div', { className: 'dsk-field dsk-field--full' },
            h('label', { className: 'dsk-field-label', htmlFor: valueId }, t('bindingValue')),
            row.kind === 'text'
              ? h('textarea', {
                  id: valueId,
                  className: 'dsk-textarea',
                  rows: 2,
                  value: row.value,
                  placeholder: valuePlaceholder,
                  maxLength: LIMITS.bindingValue,
                  spellCheck: false,
                  disabled,
                  'aria-invalid': errors.value ? 'true' : undefined,
                  'aria-describedby': errors.value ? valueErrorId : undefined,
                  onChange: (event) => onChange({ value: event.target.value }),
                })
              : h('input', {
                  id: valueId,
                  className: 'dsk-input',
                  type: 'text',
                  value: row.value,
                  placeholder: valuePlaceholder,
                  maxLength: LIMITS.bindingValue,
                  spellCheck: false,
                  autoComplete: 'off',
                  autoCapitalize: 'off',
                  disabled,
                  'aria-invalid': errors.value ? 'true' : undefined,
                  'aria-describedby': errors.value ? valueErrorId : undefined,
                  onChange: (event) => onChange({ value: event.target.value }),
                }),
            errors.value ? h('p', { id: valueErrorId, className: 'dsk-field-error' }, errors.value) : null
          ),
          row.kind === 'probe'
            ? h('div', { className: 'dsk-field dsk-field--full' },
                h('label', { className: 'dsk-field-label', htmlFor: argsId }, t('bindingArgs')),
                h('textarea', {
                  id: argsId,
                  className: 'dsk-textarea',
                  rows: 2,
                  value: row.argsText,
                  placeholder: t('bindingArgsPlaceholder'),
                  spellCheck: false,
                  disabled,
                  'aria-invalid': errors.args ? 'true' : undefined,
                  'aria-describedby': describedBy(argsHintId, errors.args && argsErrorId),
                  onChange: (event) => onChange({ argsText: event.target.value }),
                }),
                h('p', { id: argsHintId, className: 'dsk-hint' }, t('bindingArgsHint')),
                errors.args ? h('p', { id: argsErrorId, className: 'dsk-field-error' }, errors.args) : null
              )
            : null,
          h('div', { className: 'dsk-field dsk-field--full' },
            h('label', { className: 'dsk-field-label', htmlFor: descriptionId }, t('bindingDescription')),
            h('input', {
              id: descriptionId,
              className: 'dsk-input',
              type: 'text',
              value: row.description,
              placeholder: t('bindingDescriptionPlaceholder'),
              maxLength: LIMITS.bindingDescription,
              spellCheck: false,
              autoComplete: 'off',
              disabled,
              'aria-invalid': errors.description ? 'true' : undefined,
              'aria-describedby': errors.description ? descriptionErrorId : undefined,
              onChange: (event) => onChange({ description: event.target.value }),
            }),
            errors.description ? h('p', { id: descriptionErrorId, className: 'dsk-field-error' }, errors.description) : null
          )
        ),
        renderBindingStatus(t, status)
      );
    }

    // ── preview token diagnostics ─────────────────────────────────────────
    function renderToken(t, token, key) {
      const role = token.role === 'condition' ? 'condition' : 'placeholder';
      const raw = tokenRawText(token);
      const field = textOf(token.field);
      const value = token.value !== undefined && token.value !== null ? String(token.value) : '';
      const fallbackValue = token.fallback !== undefined && token.fallback !== null ? String(token.fallback) : '';
      const reason = textOf(token.reason);
      const source = textOf(token.source);
      const sourceLabel = source ? tokenSourceLabel(source, t) : '';
      const fieldBadge = field ? badge(tokenFieldLabel(field, t), 'neutral') : null;

      if (role === 'condition') {
        // `ok` only means the condition resolved; `value` carries whether the
        // branch matched (`'true'` / `'false'`), including fallback conditions.
        const matched = token.ok === true && String(token.value) === 'true';
        return h('div', { key, className: 'dsk-token' },
          h('div', { className: 'dsk-token-main' },
            h('code', { className: 'dsk-code dsk-break' }, raw || '—'),
            badge(t('previewRoleCondition'), 'neutral'),
            fieldBadge
          ),
          h('div', { className: 'dsk-token-result' },
            badge(matched ? t('tokenConditionTrue') : t('tokenConditionFalse'), matched ? 'success' : 'neutral'),
            reason ? h('span', { className: 'dsk-muted dsk-small' }, reason) : null
          )
        );
      }

      if (token.usedFallback === true) {
        return h('div', { key, className: 'dsk-token dsk-token--warn' },
          h('div', { className: 'dsk-token-main' },
            h('code', { className: 'dsk-code dsk-break' }, raw || '—'),
            badge(t('tokenFallback'), 'warn'),
            fieldBadge
          ),
          h('div', { className: 'dsk-token-result' },
            h('code', { className: 'dsk-code dsk-break' }, value || fallbackValue || t('tokenNoValue')),
            sourceLabel ? h('span', { className: 'dsk-muted dsk-small' }, t('sourceVia', { source: sourceLabel })) : null,
            reason ? h('span', { className: 'dsk-muted dsk-small' }, reason) : null
          )
        );
      }

      if (token.ok === true) {
        return h('div', { key, className: 'dsk-token' },
          h('div', { className: 'dsk-token-main' },
            h('code', { className: 'dsk-code dsk-break' }, raw || '—'),
            badge(t('tokenResolved'), 'success'),
            fieldBadge
          ),
          h('div', { className: 'dsk-token-result' },
            h('code', { className: 'dsk-code dsk-break' }, value || t('tokenNoValue')),
            sourceLabel ? h('span', { className: 'dsk-muted dsk-small' }, t('sourceVia', { source: sourceLabel })) : null
          )
        );
      }

      return h('div', { key, className: 'dsk-token dsk-token--error' },
        h('div', { className: 'dsk-token-main' },
          h('code', { className: 'dsk-code dsk-break' }, raw || '—'),
          badge(t('tokenUnresolved'), 'error'),
          fieldBadge
        ),
        h('div', { className: 'dsk-token-result' },
          h('span', { className: 'dsk-token-error-text' }, reason || t('tokenUnresolvedReason')),
          sourceLabel ? h('span', { className: 'dsk-muted dsk-small' }, t('sourceVia', { source: sourceLabel })) : null
        )
      );
    }

    // ── preview panel ─────────────────────────────────────────────────────
    function PreviewPanel(props) {
      const { t, id, skill, preview, onRefresh, onClose, stale, canRun } = props;
      const result = preview && preview.status === 'ready' ? preview.result : null;
      const tokens = result ? result.tokens : [];
      const unresolvedList = result && Array.isArray(result.unresolved) ? result.unresolved : [];
      const fallbackTokens = tokens.filter((token) => token.usedFallback === true);
      const unresolvedTokens = tokens.filter((token) => token.role !== 'condition' && token.ok !== true && token.usedFallback !== true);
      const unresolvedCount = tokens.length > 0 ? unresolvedTokens.length : unresolvedList.length;
      const name = result && result.name
        ? result.name
        : ((skill && textOf(skill.name)) || textOf(preview && preview.name) || t('unnamedSkill'));
      const pathValue = (result && result.path) || (skill && textOf(skill.path)) || '';
      const skillSource = skill ? textOf(skill.source) : '';

      return h('div', {
        id,
        className: 'dsk-preview',
        role: 'region',
        'aria-label': t('previewTitle') + ' — ' + name,
      },
        h('div', { className: 'dsk-preview-head' },
          h('div', { className: 'dsk-preview-title-wrap' },
            h('h4', { className: 'dsk-preview-title' }, t('previewTitle')),
            h('span', { className: 'dsk-preview-name' }, name),
            result ? badge(result.dynamic ? t('skillDynamic') : t('skillStatic'), result.dynamic ? 'brand' : 'neutral') : null,
            skillSource ? badge(skillSourceLabel(skillSource, t), 'neutral') : null
          ),
          h('div', { className: 'dsk-inline-actions' },
            h('button', {
              type: 'button',
              className: 'dsk-btn dsk-btn--outline dsk-btn--sm',
              disabled: canRun === false || (preview && preview.status === 'loading'),
              onClick: () => onRefresh(skill),
            }, t('previewRefresh')),
            h('button', {
              type: 'button',
              className: 'dsk-btn dsk-btn--ghost dsk-btn--sm',
              onClick: onClose,
            }, t('previewClose'))
          )
        ),
        preview && preview.status === 'loading'
          ? h('div', { className: 'dsk-preview-state', 'aria-busy': 'true' }, h(Spinner), h('span', null, t('previewLoading')))
          : null,
        preview && preview.status === 'error'
          ? h('div', { className: 'dsk-alert dsk-alert--error', role: 'alert' },
              h('div', { className: 'dsk-alert-body' },
                h('span', { className: 'dsk-alert-title' }, t('previewFailed')),
                h('span', null, preview.error || t('errorUnexpected'))
              ),
              h('button', {
                type: 'button',
                className: 'dsk-btn dsk-btn--outline dsk-btn--sm',
                disabled: canRun === false,
                onClick: () => onRefresh(skill),
              }, t('retry'))
            )
          : null,
        result
          ? h(React.Fragment, null,
              stale ? h('p', { className: 'dsk-hint' }, t('previewStale')) : null,
              h('div', { className: 'dsk-preview-meta' },
                pathValue
                  ? h(React.Fragment, null,
                      h('span', { className: 'dsk-muted dsk-small' }, t('skillPathLabel') + ':'),
                      h('code', { className: 'dsk-code dsk-break' }, pathValue)
                    )
                  : null,
                typeof result.durationMs === 'number'
                  ? h('span', { className: 'dsk-muted dsk-small' }, t('previewMeta', { ms: Math.max(0, Math.round(result.durationMs)) }))
                  : null
              ),
              h('div', { className: 'dsk-preview-block' },
                h('h5', { className: 'dsk-preview-block-title' }, t('previewDescription')),
                h('div', { className: 'dsk-preview-text' }, result.description.length > 0 ? result.description : t('emptyValue'))
              ),
              typeof result.whenToUse === 'string' && result.whenToUse.length > 0
                ? h('div', { className: 'dsk-preview-block' },
                    h('h5', { className: 'dsk-preview-block-title' }, t('previewWhenToUse')),
                    h('div', { className: 'dsk-preview-text' }, result.whenToUse)
                  )
                : null,
              h('div', { className: 'dsk-preview-block' },
                h('h5', { className: 'dsk-preview-block-title' }, t('previewContent')),
                h('pre', {
                  className: 'dsk-pre',
                  tabIndex: 0,
                  'aria-label': t('previewContent'),
                }, result.content.length > 0 ? result.content : t('emptyValue'))
              ),
              h('div', { className: 'dsk-preview-block' },
                h('h5', { className: 'dsk-preview-block-title' }, t('previewTokens')),
                tokens.length === 0 && unresolvedList.length === 0
                  ? h('p', { className: 'dsk-hint' }, t('previewNoTokens'))
                  : h('div', { className: 'dsk-tokens' },
                      tokens.length > 0
                        ? h('p', { className: 'dsk-muted dsk-small' }, t('previewTokensSummary', {
                            total: tokens.length,
                            unresolved: unresolvedCount,
                            fallbacks: fallbackTokens.length,
                          }))
                        : null,
                      unresolvedCount > 0
                        ? h('div', { className: 'dsk-alert dsk-alert--error dsk-alert--inline', role: 'status' },
                            h('span', null, t('previewUnresolvedNotice', { n: unresolvedCount }))
                          )
                        : null,
                      tokens.map((token, index) => renderToken(
                        t,
                        token,
                        index + ':' + textOf(token.raw) + ':' + textOf(token.expr)
                      )),
                      tokens.length === 0
                        ? unresolvedList.map((item, index) => h('div', { key: 'unresolved-' + index, className: 'dsk-token dsk-token--error' },
                            h('div', { className: 'dsk-token-main' },
                              h('code', { className: 'dsk-code dsk-break' }, displayExprText(item.expr)),
                              badge(t('tokenUnresolved'), 'error')
                            ),
                            h('div', { className: 'dsk-token-result' },
                              h('span', { className: 'dsk-token-error-text' }, textOf(item.reason) || t('tokenUnresolvedReason'))
                            )
                          ))
                        : null
                    )
              )
            )
          : null
      );
    }

    // ── settings page ─────────────────────────────────────────────────────
    function DynamicSkillsSection(props) {
      const { t, form, useConfig, close } = props;
      const uid = useSafeId();
      const rootRef = useRef(null);

      const rawState = useConfig((snapshot) => snapshot);
      const state = isRecord(rawState) ? rawState : EMPTY_SNAPSHOT;
      const status = state.status === 'ready' || state.status === 'unavailable' ? state.status : 'loading';

      const accepted = useMemo(
        () => (status === 'ready' && isRecord(state.value) ? normalizeAccepted(state.value) : null),
        [status, state.value]
      );
      const acceptedKey = useMemo(() => (accepted ? acceptedKeyOf(accepted) : ''), [accepted]);
      const revision = typeof state.revision === 'number' && Number.isFinite(state.revision) ? state.revision : undefined;
      const latestRevisionRef = useRef(revision);
      latestRevisionRef.current = revision;
      // Revision the dirty draft was built from. Saves pass this fence to the
      // Host so edits made elsewhere cannot be silently overwritten.
      const draftBaseRevisionRef = useRef(revision);

      const [draft, setDraft] = useState(() => (accepted ? editFromAccepted(accepted) : null));
      const [syntaxOpen, setSyntaxOpen] = useState(true);
      const draftRef = useRef(draft);
      const acceptedRef = useRef(accepted);
      const acceptedKeyRef = useRef(acceptedKey);
      const dirtyRef = useRef(false);
      const resyncRef = useRef(false);
      const [resyncTick, setResyncTick] = useState(0);
      const [notice, setNotice] = useState(null);
      const [saving, setSaving] = useState(false);
      const savingRef = useRef(false);
      const mountedRef = useRef(true);

      const [scanning, setScanning] = useState(false);
      const scanningRef = useRef(false);
      const scanSeqRef = useRef(0);
      const [scanResult, setScanResult] = useState(null);
      const [scanError, setScanError] = useState(null);
      const [scanOptionsKey, setScanOptionsKey] = useState('');

      const [refreshing, setRefreshing] = useState(false);
      const refreshingRef = useRef(false);
      const [skillsNotice, setSkillsNotice] = useState(null);

      const [preview, setPreview] = useState(null);
      const previewSeqRef = useRef(0);

      useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
      }, []);

      // Adopt Host snapshots only while the draft is clean (or right after a
      // save/reset), so unrelated updates never clobber unsaved edits.
      useEffect(() => {
        if (status !== 'ready' || accepted === null) return;
        acceptedRef.current = accepted;
        acceptedKeyRef.current = acceptedKey;
        const latest = typeof state.revision === 'number' && Number.isFinite(state.revision) ? state.revision : latestRevisionRef.current;
        latestRevisionRef.current = latest;
        const current = draftRef.current;
        if (current === null || resyncRef.current) {
          resyncRef.current = false;
          const next = editFromAccepted(accepted);
          draftRef.current = next;
          dirtyRef.current = false;
          draftBaseRevisionRef.current = latest;
          setDraft(next);
          return;
        }
        const key = draftKeyOf(current);
        if (!dirtyRef.current) {
          if (key !== acceptedKey) {
            const next = editFromAccepted(accepted);
            draftRef.current = next;
            dirtyRef.current = false;
            draftBaseRevisionRef.current = latest;
            setDraft(next);
          }
          return;
        }
        dirtyRef.current = key !== acceptedKey;
        if (!dirtyRef.current) draftBaseRevisionRef.current = latest;
      }, [accepted, acceptedKey, status, resyncTick, revision]);

      // Derived state.
      const dirty = draft !== null && accepted !== null && draftKeyOf(draft) !== acceptedKey;
      const validation = useMemo(
        () => (draft ? validateDraft(draft, t) : { rowResults: [], fieldErrors: {}, count: 0 }),
        [draft, t]
      );
      const writable = state.writable === true;
      const ready = status === 'ready' && accepted !== null && draft !== null;
      const editable = ready && writable && !saving;
      const canRunDraftActions = validation.count === 0;
      const nonBlankBindings = draft ? countNonBlankBindings(draft.bindings) : 0;
      const currentOptions = useMemo(
        () => (draft ? buildOptions(draft, accepted || DEFAULT_CONFIG) : null),
        [draft, accepted]
      );
      const currentOptionsKey = useMemo(() => optionsKeyOf(currentOptions), [currentOptions]);
      const scanStale = Boolean(scanResult) && scanOptionsKey.length > 0 && scanOptionsKey !== currentOptionsKey;
      const previewStale = Boolean(preview) && preview.status === 'ready' && preview.optionsKey !== previewKeyOf(currentOptionsKey, scanResult && scanResult.cwd);
      const bindingStatuses = useMemo(
        () => (draft ? draft.bindings.map((row) => scannedBindingStatus(row, scanResult, t)) : []),
        [draft, scanResult, t]
      );

      // ── draft mutations ────────────────────────────────────────────────
      const applyDraft = useCallback((next, nextDirty) => {
        const wasDirty = dirtyRef.current;
        draftRef.current = next;
        if (typeof nextDirty === 'boolean') {
          dirtyRef.current = nextDirty;
        } else {
          const currentAccepted = acceptedRef.current;
          dirtyRef.current = currentAccepted !== null && draftKeyOf(next) !== acceptedKeyRef.current;
        }
        // Starting from a clean draft (or returning to it) rebases on the
        // latest accepted revision; continuing a dirty draft keeps its fence.
        if (!wasDirty || !dirtyRef.current) {
          draftBaseRevisionRef.current = latestRevisionRef.current;
        }
        setDraft(next);
      }, []);

      const mutateDraft = useCallback((updater) => {
        const current = draftRef.current;
        if (current === null) return;
        const next = updater(current);
        if (next === current) return;
        applyDraft(next);
        setNotice(null);
      }, [applyDraft]);

      const updateField = useCallback((field, value) => {
        mutateDraft((current) => ({ ...current, [field]: value }));
      }, [mutateDraft]);

      const updateBinding = useCallback((key, patch) => {
        mutateDraft((current) => ({
          ...current,
          bindings: current.bindings.map((row) => (row.key === key ? { ...row, ...patch } : row)),
        }));
      }, [mutateDraft]);

      const removeBinding = useCallback((key) => {
        mutateDraft((current) => ({
          ...current,
          bindings: current.bindings.filter((row) => row.key !== key),
        }));
      }, [mutateDraft]);

      const addBindingRow = useCallback(() => {
        if (!editable) return;
        let atLimit = false;
        mutateDraft((current) => {
          if (countNonBlankBindings(current.bindings) >= LIMITS.bindings) {
            atLimit = true;
            return current;
          }
          return {
            ...current,
            bindings: [
              ...current.bindings,
              { key: nextRowKey(), name: '', kind: 'tool', value: '', argsText: '', description: '' },
            ],
          };
        });
        if (atLimit) setNotice({ tone: 'error', text: t('errTooManyBindings') });
      }, [editable, mutateDraft, t]);

      const addCandidate = useCallback((candidate) => {
        if (!editable || !candidate) return;
        const name = textOf(candidate.name).trim();
        if (!isValidBindingName(name)) return;
        const kind = BINDING_KINDS.includes(candidate.kind) ? candidate.kind : 'text';
        const value = textOf(candidate.value);
        let atLimit = false;
        mutateDraft((current) => {
          const index = current.bindings.findIndex((row) => row.name.trim() === name);
          if (index !== -1) {
            const bindings = current.bindings.slice();
            const existing = bindings[index];
            bindings[index] = { ...existing, name, kind, value, argsText: '' };
            return { ...current, bindings };
          }
          if (countNonBlankBindings(current.bindings) >= LIMITS.bindings) {
            atLimit = true;
            return current;
          }
          return {
            ...current,
            bindings: [
              ...current.bindings,
              { key: nextRowKey(), name, kind, value, argsText: '', description: '' },
            ],
          };
        });
        if (atLimit) setNotice({ tone: 'error', text: t('errTooManyBindings') });
      }, [editable, mutateDraft, t]);

      const handleReset = useCallback(() => {
        if (!editable || acceptedRef.current === null) return;
        const next = editFromAccepted(acceptedRef.current);
        applyDraft(next, false);
        setNotice({ tone: 'info', text: t('statusReset') });
      }, [applyDraft, editable, t]);

      const toggleEnabled = useCallback(() => {
        if (!editable) return;
        mutateDraft((current) => ({ ...current, enabled: !current.enabled }));
      }, [editable, mutateDraft]);

      const focusFirstInvalid = useCallback(() => {
        const root = rootRef.current;
        if (!root || typeof root.querySelector !== 'function') return;
        const target = root.querySelector('[aria-invalid="true"]');
        if (target && typeof target.focus === 'function') {
          try { target.focus(); } catch { /* ignore */ }
        }
      }, []);

      // ── save / reset ───────────────────────────────────────────────────
      const handleSave = useCallback(async () => {
        if (savingRef.current) return;
        const current = draftRef.current;
        const currentAccepted = acceptedRef.current;
        if (current === null || currentAccepted === null || status !== 'ready' || !writable) return;
        const check = validateDraft(current, t);
        if (check.count > 0) {
          setNotice({ tone: 'error', text: t('statusInvalid', { n: check.count }) });
          focusFirstInvalid();
          return;
        }
        const latestRevision = latestRevisionRef.current;
        if (latestRevision === undefined) {
          setNotice({ tone: 'error', text: t('errorNotReady') });
          return;
        }
        const baseRevision = draftBaseRevisionRef.current ?? latestRevision;
        if (baseRevision !== latestRevision) {
          // Someone else saved while this draft was dirty. Refuse once and set
          // the fence to the newest revision, so an explicit second Save
          // overwrites and a Reset discards the draft; the Host still fences
          // against any change that happens during the retry.
          draftBaseRevisionRef.current = latestRevision;
          setNotice({ tone: 'error', text: t('statusSaveStale') });
          return;
        }
        if (!form || typeof form.mutate !== 'function') {
          setNotice({ tone: 'error', text: t('unavailableBody') });
          return;
        }
        const ops = buildOps(current);
        savingRef.current = true;
        setSaving(true);
        setNotice(null);
        try {
          const acceptedWrite = await form.mutate(ops, baseRevision);
          if (!acceptedWrite) {
            // Conflict or refusal: the form's recovery read refreshes `state`;
            // unsaved edits stay in the draft for review and retry.
            const refusedSnapshot = readReadyFormSnapshot(form);
            const refusedRevision = refusedSnapshot && typeof refusedSnapshot.revision === 'number' && Number.isFinite(refusedSnapshot.revision)
              ? refusedSnapshot.revision
              : undefined;
            if (refusedRevision !== undefined) {
              latestRevisionRef.current = refusedRevision;
              draftBaseRevisionRef.current = refusedRevision;
            }
            setNotice({ tone: 'error', text: t('statusSaveRefused') });
            return;
          }
          const snapshot = readReadyFormSnapshot(form);
          if (snapshot) {
            const snapshotRevision = typeof snapshot.revision === 'number' && Number.isFinite(snapshot.revision)
              ? snapshot.revision
              : latestRevisionRef.current;
            latestRevisionRef.current = snapshotRevision;
            draftBaseRevisionRef.current = snapshotRevision;
            const nextAccepted = normalizeAccepted(snapshot.value);
            const nextEdit = editFromAccepted(nextAccepted);
            acceptedRef.current = nextAccepted;
            acceptedKeyRef.current = acceptedKeyOf(nextAccepted);
            applyDraft(nextEdit, false);
          } else {
            resyncRef.current = true;
            setResyncTick((tick) => tick + 1);
          }
          setNotice({ tone: 'success', text: t('statusSaved') });
        } catch (error) {
          setNotice({ tone: 'error', text: t('statusSaveFailed', { detail: rpcErrorText(error, t) }) });
        } finally {
          savingRef.current = false;
          setSaving(false);
        }
      }, [applyDraft, focusFirstInvalid, form, status, t, writable]);

      // ── RPC actions: scan, refresh, preview ────────────────────────────
      const handleScan = useCallback(async () => {
        if (scanningRef.current || refreshingRef.current) return;
        const current = draftRef.current;
        if (current && validateDraft(current, t).count > 0) {
          setNotice({ tone: 'error', text: t('scanBlockedInvalid') });
          return;
        }
        const options = current ? buildOptions(current, acceptedRef.current || DEFAULT_CONFIG) : null;
        const requestId = ++scanSeqRef.current;
        scanningRef.current = true;
        setScanning(true);
        setScanError(null);
        setSkillsNotice(null);
        try {
          const result = await postRpc('scan', options ? { options } : {});
          if (!mountedRef.current || requestId !== scanSeqRef.current) return;
          const safe = sanitizeScanResult(result);
          if (!safe) throw unexpectedResponseError();
          setScanResult(safe);
          setScanOptionsKey(optionsKeyOf(options));
          setPreview((previous) => {
            if (previous && previous.path && !safe.skills.some((skill) => skill.path === previous.path)) return null;
            return previous;
          });
        } catch (error) {
          if (!mountedRef.current || requestId !== scanSeqRef.current) return;
          setScanError(rpcErrorText(error, t));
        } finally {
          if (requestId === scanSeqRef.current) {
            scanningRef.current = false;
            setScanning(false);
          }
        }
      }, [t]);

      const handleRefreshSkills = useCallback(async () => {
        if (refreshingRef.current || scanningRef.current) return;
        const pendingDraft = draftRef.current;
        if (pendingDraft && validateDraft(pendingDraft, t).count > 0) {
          setNotice({ tone: 'error', text: t('scanBlockedInvalid') });
          return;
        }
        refreshingRef.current = true;
        setRefreshing(true);
        setSkillsNotice(null);
        try {
          try {
            await postRpc('refresh', {});
          } catch (error) {
            if (!mountedRef.current) return;
            setSkillsNotice({ tone: 'error', text: t('skillsRefreshFailed', { detail: rpcErrorText(error, t) }) });
            return;
          }
          if (!mountedRef.current) return;
          const current = draftRef.current;
          const options = current ? buildOptions(current, acceptedRef.current || DEFAULT_CONFIG) : null;
          let result;
          try {
            result = await postRpc('scan', options ? { options } : {});
          } catch (error) {
            if (!mountedRef.current) return;
            const detail = rpcErrorText(error, t);
            setScanError(detail);
            setSkillsNotice({ tone: 'error', text: t('skillsRefreshScanFailed', { detail }) });
            return;
          }
          if (!mountedRef.current) return;
          const safe = sanitizeScanResult(result);
          if (!safe) {
            const detail = rpcErrorText(unexpectedResponseError(), t);
            setScanError(detail);
            setSkillsNotice({ tone: 'error', text: t('skillsRefreshScanFailed', { detail }) });
            return;
          }
          setScanResult(safe);
          setScanError(null);
          setScanOptionsKey(optionsKeyOf(options));
          setPreview((previous) => {
            if (previous && previous.path && !safe.skills.some((skill) => skill.path === previous.path)) return null;
            return previous;
          });
          setSkillsNotice({ tone: 'success', text: t('skillsRefreshed') });
        } finally {
          refreshingRef.current = false;
          setRefreshing(false);
        }
      }, [t]);

      const runPreview = useCallback(async (skill) => {
        const skillPath = skill && typeof skill.path === 'string' ? skill.path : '';
        if (skillPath.length === 0) return;
        const current = draftRef.current;
        if (current && validateDraft(current, t).count > 0) {
          setNotice({ tone: 'error', text: t('scanBlockedInvalid') });
          return;
        }
        const options = current ? buildOptions(current, acceptedRef.current || DEFAULT_CONFIG) : null;
        const optionKey = optionsKeyOf(options);
        const cwd = scanResult && typeof scanResult.cwd === 'string' && scanResult.cwd.length > 0 ? scanResult.cwd : undefined;
        const payload = { skillPath, ...(cwd ? { cwd } : {}), ...(options ? { options } : {}) };
        const skillName = textOf(skill && skill.name);
        const previewKey = previewKeyOf(optionKey, cwd);
        const requestId = ++previewSeqRef.current;
        setPreview({ path: skillPath, name: skillName, status: 'loading', result: null, error: null, optionsKey: previewKey });
        try {
          const result = await postRpc('preview', payload);
          if (!mountedRef.current || requestId !== previewSeqRef.current) return;
          const safe = sanitizePreviewResult(result);
          if (!safe) throw unexpectedResponseError();
          setPreview({ path: skillPath, name: skillName, status: 'ready', result: safe, error: null, optionsKey: previewKey });
        } catch (error) {
          if (!mountedRef.current || requestId !== previewSeqRef.current) return;
          setPreview({ path: skillPath, name: skillName, status: 'error', result: null, error: rpcErrorText(error, t), optionsKey: previewKey });
        }
      }, [scanResult, t]);

      const handlePreviewClick = useCallback((skill) => {
        const skillPath = skill && typeof skill.path === 'string' ? skill.path : '';
        if (skillPath.length === 0) return;
        if (preview && preview.path === skillPath) {
          previewSeqRef.current += 1;
          setPreview(null);
          return;
        }
        void runPreview(skill);
      }, [preview, runPreview]);

      const closePreview = useCallback(() => {
        previewSeqRef.current += 1;
        setPreview(null);
      }, []);

      const reloadPage = useCallback(() => {
        try {
          if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
            window.location.reload();
          }
        } catch { /* ignore */ }
      }, []);

      // ── header / state cards ───────────────────────────────────────────
      const headingId = uid + '-heading';
      const enabledId = uid + '-enabled';
      const enabledLabelId = uid + '-enabled-label';
      let statusInfo = null;
      if (ready) {
        if (saving) statusInfo = { tone: 'info', text: t('statusSaving') };
        else if (notice) {
          if (notice.tone === 'error') statusInfo = { tone: 'error', text: t('statusNotSaved') };
          else if (notice.tone === 'success') statusInfo = { tone: 'success', text: notice.text };
          else statusInfo = { tone: 'neutral', text: notice.text };
        } else if (validation.count > 0) statusInfo = { tone: 'error', text: t('statusInvalid', { n: validation.count }) };
        else if (dirty) statusInfo = { tone: 'warn', text: t('statusDirty') };
        else statusInfo = { tone: 'neutral', text: t('statusClean') };
      }

      const enabledToggle = ready && draft
        ? h('div', { className: 'dsk-header-toggle' },
            h(Switch, {
              id: enabledId,
              checked: draft.enabled === true,
              onChange: toggleEnabled,
              disabled: !editable,
              labelledBy: enabledLabelId,
            }),
            h('div', { className: 'dsk-toggle-text' },
              h('span', { id: enabledLabelId, className: 'dsk-switch-label' }, t('enabled')),
              h('span', { className: 'dsk-toggle-hint' }, t('enabledHint'))
            )
          )
        : null;

      const headerNode = h('header', { className: 'dsk-header' },
        h('div', { className: 'dsk-header-top' },
          h('div', { className: 'dsk-header-copy' },
            h('h2', { id: headingId, className: 'dsk-title' }, t('title')),
            h('p', { className: 'dsk-subtitle' }, t('subtitle'))
          ),
          enabledToggle
        ),
        ready
          ? h('div', { className: 'dsk-header-bar' },
              statusInfo
                ? h('div', {
                    className: 'dsk-status dsk-status--' + statusInfo.tone,
                    role: 'status',
                    'aria-live': 'polite',
                  },
                    h('span', { className: 'dsk-status-dot', 'aria-hidden': 'true' }),
                    h('span', null, statusInfo.text)
                  )
                : null,
              h('div', { className: 'dsk-inline-actions' },
                h('button', {
                  type: 'button',
                  className: 'dsk-btn dsk-btn--outline',
                  disabled: !editable || !dirty,
                  title: t('resetTitle'),
                  onClick: handleReset,
                }, t('reset')),
                h('button', {
                  type: 'button',
                  className: 'dsk-btn dsk-btn--primary',
                  disabled: !editable || !dirty,
                  onClick: handleSave,
                }, saving ? h('span', { className: 'dsk-btn-inner' }, h(Spinner), t('saving')) : t('save'))
              )
            )
          : null
      );

      if (status === 'unavailable') {
        return h('div', { className: 'dsk-root', ref: rootRef },
          h('style', { key: 'dsk-style' }, CSS),
          headerNode,
          h('div', { className: 'dsk-card dsk-statecard', role: 'alert' },
            h('h3', { className: 'dsk-statecard-title' }, t('unavailableTitle')),
            h('p', { className: 'dsk-statecard-body' }, t('unavailableBody')),
            h('p', { className: 'dsk-hint' }, t('unavailableHint')),
            h('div', { className: 'dsk-inline-actions' },
              h('button', { type: 'button', className: 'dsk-btn dsk-btn--outline', onClick: reloadPage }, t('reloadPage')),
              typeof close === 'function'
                ? h('button', { type: 'button', className: 'dsk-btn dsk-btn--ghost', onClick: close }, t('closeSettings'))
                : null
            )
          )
        );
      }

      if (!ready || draft === null) {
        return h('div', { className: 'dsk-root', ref: rootRef },
          h('style', { key: 'dsk-style' }, CSS),
          headerNode,
          h('div', { className: 'dsk-card dsk-statecard', 'aria-busy': 'true' },
            h('div', { className: 'dsk-state-row' }, h(Spinner), h('h3', { className: 'dsk-statecard-title' }, t('loading'))),
            h('p', { className: 'dsk-hint' }, t('loadingHint'))
          )
        );
      }

      // ── sections ───────────────────────────────────────────────────────
      const bindingsHeadingId = uid + '-bindings';
      const scanHeadingId = uid + '-scan';
      const skillsHeadingId = uid + '-skills';

      const bindingsSection = h(Section, {
        id: bindingsHeadingId,
        title: t('bindingsTitle'),
        description: t('bindingsDesc'),
      },
        h('div', { className: 'dsk-card' },
          draft.bindings.length === 0
            ? h('div', { className: 'dsk-empty' },
                h('p', { className: 'dsk-empty-title' }, t('bindingsEmptyTitle')),
                h('p', { className: 'dsk-empty-body' }, t('bindingsEmptyBody'))
              )
            : h('div', { className: 'dsk-binding-list' },
                draft.bindings.map((row, index) => h(BindingRow, {
                  key: row.key,
                  t,
                  uid,
                  row,
                  index,
                  result: validation.rowResults[index],
                  status: bindingStatuses[index],
                  editable,
                  onChange: (patch) => updateBinding(row.key, patch),
                  onRemove: () => removeBinding(row.key),
                }))
              ),
          validation.fieldErrors.bindings
            ? h('p', { className: 'dsk-field-error' }, validation.fieldErrors.bindings)
            : null,
          h('div', { className: 'dsk-action-row' },
            h('div', { className: 'dsk-inline-actions' },
              h('button', {
                type: 'button',
                className: 'dsk-btn dsk-btn--outline',
                disabled: !editable || nonBlankBindings >= LIMITS.bindings,
                title: nonBlankBindings >= LIMITS.bindings ? t('errTooManyBindings') : undefined,
                onClick: addBindingRow,
              }, t('addBinding')),
              h('span', { className: 'dsk-muted dsk-small' }, t('bindingScanHint'))
            )
          ),
          h('p', { className: 'dsk-hint' }, t('kindsLegend'))
        )
      );

      // Scan → advanced settings controls.
      const includeDefaultsId = uid + '-include-defaults';
      const includeDefaultsLabelId = uid + '-include-defaults-label';
      const includeDefaultsRow = h('div', { className: 'dsk-action-row' },
        h('div', { className: 'dsk-header-toggle' },
          h(Switch, {
            id: includeDefaultsId,
            checked: draft.includeDefaultRoots === true,
            onChange: (next) => { if (editable) updateField('includeDefaultRoots', next); },
            disabled: !editable,
            labelledBy: includeDefaultsLabelId,
          }),
          h('div', { className: 'dsk-toggle-text' },
            h('span', { id: includeDefaultsLabelId, className: 'dsk-switch-label' }, t('includeDefaultRoots')),
            h('span', { className: 'dsk-toggle-hint' }, t('includeDefaultRootsHint'))
          )
        )
      );

      const renderListField = (field, textField, labelKey, hintKey, rows) => {
        const id = uid + '-' + field;
        const hintId = id + '-hint';
        const errorId = id + '-error';
        const error = validation.fieldErrors[field];
        return h('div', { className: 'dsk-field', key: field },
          h('label', { className: 'dsk-field-label', htmlFor: id }, t(labelKey)),
          h('textarea', {
            id,
            className: 'dsk-textarea',
            rows,
            value: draft[textField],
            spellCheck: false,
            disabled: !editable,
            'aria-invalid': error ? 'true' : undefined,
            'aria-describedby': error ? errorId + ' ' + hintId : hintId,
            onChange: (event) => updateField(textField, event.target.value),
          }),
          error ? h('p', { id: errorId, className: 'dsk-field-error' }, error) : null,
          h('p', { id: hintId, className: 'dsk-hint' }, t(hintKey))
        );
      };

      const unresolvedModeId = uid + '-unresolved-mode';
      const unresolvedModeField = h('div', { className: 'dsk-field' },
        h('label', { className: 'dsk-field-label', htmlFor: unresolvedModeId }, t('unresolvedMode')),
        h('select', {
          id: unresolvedModeId,
          className: 'dsk-select',
          value: draft.unresolvedMode,
          disabled: !editable,
          'aria-describedby': unresolvedModeId + '-hint',
          onChange: (event) => updateField('unresolvedMode', event.target.value === 'empty' ? 'empty' : 'keep'),
        },
          h('option', { value: 'keep' }, t('unresolvedKeep')),
          h('option', { value: 'empty' }, t('unresolvedEmpty'))
        ),
        h('p', { id: unresolvedModeId + '-hint', className: 'dsk-hint' }, t('unresolvedModeHint'))
      );

      const renderNumericField = (field, textField, labelKey, hintKey, range) => {
        const id = uid + '-' + field;
        const hintId = id + '-hint';
        const errorId = id + '-error';
        const error = validation.fieldErrors[field];
        return h('div', { className: 'dsk-field', key: field },
          h('label', { className: 'dsk-field-label', htmlFor: id }, t(labelKey)),
          h('input', {
            id,
            className: 'dsk-input',
            type: 'number',
            inputMode: 'numeric',
            min: range[0],
            max: range[1],
            step: 1,
            value: draft[textField],
            disabled: !editable,
            'aria-invalid': error ? 'true' : undefined,
            'aria-describedby': error ? errorId + ' ' + hintId : hintId,
            onChange: (event) => updateField(textField, event.target.value),
          }),
          error ? h('p', { id: errorId, className: 'dsk-field-error' }, error) : null,
          h('p', { id: hintId, className: 'dsk-hint' }, t(hintKey))
        );
      };

      const numericFields = [
        renderNumericField('scanDepth', 'scanDepthText', 'scanDepth', 'scanDepthHint', LIMITS.scanDepth),
        renderNumericField('scanMaxEntries', 'scanMaxEntriesText', 'scanMaxEntries', 'scanMaxEntriesHint', LIMITS.scanMaxEntries),
        renderNumericField('scanTimeoutMs', 'scanTimeoutMsText', 'scanTimeoutMs', 'scanTimeoutHint', LIMITS.scanTimeoutMs),
        renderNumericField('probeTimeoutMs', 'probeTimeoutMsText', 'probeTimeoutMs', 'probeTimeoutHint', LIMITS.probeTimeoutMs),
        renderNumericField('cacheTtlMs', 'cacheTtlMsText', 'cacheTtlMs', 'cacheTtlHint', LIMITS.cacheTtlMs),
      ];

      // Scan result cards.
      const renderScanResults = () => {
        if (!scanResult) return null;
        const skills = scanResult.skills;
        const dynamicCount = skills.filter((skill) => skill.dynamic === true).length;
        const staticCount = skills.length - dynamicCount;
        const resolvedBindings = scanResult.bindings.filter((binding) => binding.resolved === true).length;
        const unresolvedBindings = scanResult.bindings.length - resolvedBindings;
        const env = scanResult.environment || {};
        const envParts = [env.platform, env.arch, env.node, env.hostname]
          .filter((part) => typeof part === 'string' && part.length > 0);
        const chips = [
          t('scanSummarySkills', { n: skills.length, dynamic: dynamicCount, static: staticCount }),
          t('scanSummaryCandidates', { n: scanResult.candidates.length }),
          t('scanSummaryUnresolved', { n: scanResult.unresolved.length }),
          t('scanSummaryWarnings', { n: scanResult.warnings.length }),
          t('scanSummaryBindings', { resolved: resolvedBindings, unresolved: unresolvedBindings }),
          t('scanSummaryTools', { n: scanResult.scan.tools }),
          t('scanSummaryRoots', { n: scanResult.scan.roots }),
          t('scanSummaryDuration', { ms: Math.max(0, Math.round(scanResult.durationMs)) }),
        ];

        const candidateGroups = [
          { kind: 'tool', labelKey: 'candidateGroupTools' },
          { kind: 'path', labelKey: 'candidateGroupPaths' },
          { kind: 'env', labelKey: 'candidateGroupEnvs' },
          { kind: 'other', labelKey: 'candidateGroupOther' },
        ];
        const byKind = { tool: [], path: [], env: [], other: [] };
        for (const candidate of scanResult.candidates) {
          if (candidate.kind === 'tool' || candidate.kind === 'path' || candidate.kind === 'env') byKind[candidate.kind].push(candidate);
          else byKind.other.push(candidate);
        }

        const renderCandidate = (candidate, index) => {
          const name = textOf(candidate.name);
          const kind = candidate.kind;
          const value = textOf(candidate.value);
          const addState = candidateAddState(candidate, draft.bindings);
          const atLimit = nonBlankBindings >= LIMITS.bindings;
          const invalid = addState.state === 'invalid';
          const disabled = !editable
            || invalid
            || addState.state === 'added'
            || (addState.state === 'add' && atLimit);
          const actionLabel = addState.state === 'added'
            ? t('candidateAdded')
            : addState.state === 'replace'
              ? t('candidateReplace')
              : t('candidateAdd');
          const detail = candidate.source === 'scan' && typeof candidate.detail === 'string' && candidate.detail.trim().length > 0
            ? candidate.detail.trim()
            : '';
          return h('li', { key: kind + ':' + name + ':' + value + ':' + index, className: 'dsk-candidate' },
            h('div', { className: 'dsk-candidate-main' },
              h('code', { className: 'dsk-code' }, name || '—'),
              (kind !== 'env' || value !== name) && value.length > 0
                ? h('code', { className: 'dsk-code dsk-break dsk-candidate-value' }, value)
                : null,
              h('span', { className: 'dsk-badge' }, candidateSourceLabel(candidate, t)),
              detail ? h('span', { className: 'dsk-muted dsk-small' }, detail) : null,
              invalid ? h('span', { className: 'dsk-field-error dsk-small' }, t('candidateInvalidName')) : null
            ),
            h('button', {
              type: 'button',
              className: 'dsk-btn dsk-btn--outline dsk-btn--sm',
              disabled,
              title: invalid
                ? t('candidateInvalidName')
                : (addState.state === 'add' && atLimit ? t('errTooManyBindings') : undefined),
              'aria-label': actionLabel + ': ' + name,
              onClick: () => addCandidate(candidate),
            }, actionLabel)
          );
        };

        const candidateNodes = candidateGroups.map(({ kind, labelKey }) => {
          const items = byKind[kind];
          if (items.length === 0) return null;
          return h('div', { key: kind, className: 'dsk-candidate-group' },
            h('h5', { className: 'dsk-candidate-group-title' }, t(labelKey, { n: items.length })),
            h('ul', { className: 'dsk-candidate-list' }, items.map(renderCandidate))
          );
        });
        const candidatesNode = h('div', { className: 'dsk-result-block' },
          h('div', { className: 'dsk-result-head' },
            h('h4', { className: 'dsk-result-block-title' }, t('candidatesTitle')),
            h('span', { className: 'dsk-muted dsk-small' }, t('candidatesAddHint'))
          ),
          scanResult.candidates.length === 0
            ? h('p', { className: 'dsk-hint' }, t('candidatesEmpty'))
            : h('div', { className: 'dsk-candidate-groups' }, candidateNodes)
        );

        const unresolvedGroups = groupUnresolved(scanResult);
        const unresolvedNode = h('div', { className: 'dsk-result-block' },
          h('div', { className: 'dsk-result-head' },
            h('h4', { className: 'dsk-result-block-title' }, t('unresolvedTitle')),
            h('span', { className: 'dsk-muted dsk-small' }, t('scanSummaryUnresolved', { n: scanResult.unresolved.length }))
          ),
          unresolvedGroups.length === 0
            ? h('p', { className: 'dsk-hint' }, t('unresolvedEmpty'))
            : h('div', { className: 'dsk-unresolved-groups' },
                unresolvedGroups.map((group) => h('div', {
                  key: group.name || '__other__',
                  className: 'dsk-unresolved-group',
                },
                  h('div', { className: 'dsk-unresolved-skill' },
                    h('code', { className: 'dsk-code' }, group.name || t('unresolvedOtherSkills'))
                  ),
                  h('ul', { className: 'dsk-unresolved-list' },
                    group.items.map((item, index) => h('li', {
                      key: index + ':' + item.expr + ':' + item.reason,
                      className: 'dsk-unresolved-item',
                    },
                      h('code', { className: 'dsk-code dsk-break' }, displayExprText(item.expr)),
                      h('span', { className: 'dsk-unresolved-reason' }, item.reason || t('tokenUnresolvedReason'))
                    ))
                  )
                ))
              )
        );

        const warningsNode = scanResult.warnings.length === 0
          ? null
          : h('div', { className: 'dsk-result-block' },
              h('div', { className: 'dsk-result-head' },
                h('h4', { className: 'dsk-result-block-title' }, t('warningsTitle')),
                h('span', { className: 'dsk-muted dsk-small' }, t('scanSummaryWarnings', { n: scanResult.warnings.length }))
              ),
              h('ul', { className: 'dsk-warning-list' },
                scanResult.warnings.map((warning, index) => h('li', { key: index, className: 'dsk-warning-item' },
                  warning.path ? h('code', { className: 'dsk-code dsk-break' }, warning.path) : null,
                  h('span', { className: 'dsk-warning-message' }, warning.message || t('tokenUnresolvedReason'))
                ))
              )
            );

        return h('div', { className: 'dsk-result-card' },
          h('div', { className: 'dsk-result-head' },
            h('h4', { className: 'dsk-result-block-title' }, t('scanResultsTitle')),
            scanStale ? h('span', { className: 'dsk-hint' }, t('scanStale')) : null
          ),
          h('div', { className: 'dsk-chips' }, chips.map((chip, index) => h('span', { key: index, className: 'dsk-chip' }, chip))),
          scanResult.scan.timedOut
            ? h('div', { className: 'dsk-alert dsk-alert--warn dsk-alert--inline', role: 'status' }, h('span', null, t('scanTimedOut')))
            : null,
          h('div', { className: 'dsk-kv' },
            scanResult.cwd
              ? h('div', { className: 'dsk-kv-row' },
                  h('span', { className: 'dsk-kv-label' }, t('scanSummaryWorkspace')),
                  h('code', { className: 'dsk-code dsk-break' }, scanResult.cwd)
                )
              : null,
            scanResult.projectRoot
              ? h('div', { className: 'dsk-kv-row' },
                  h('span', { className: 'dsk-kv-label' }, t('scanSummaryProject')),
                  h('code', { className: 'dsk-code dsk-break' }, scanResult.projectRoot)
                )
              : null,
            envParts.length > 0
              ? h('div', { className: 'dsk-kv-row' },
                  h('span', { className: 'dsk-kv-label' }, t('scanEnvironment')),
                  h('span', null, envParts.join(' · '))
                )
              : null
          ),
          candidatesNode,
          h('div', { className: 'dsk-results-split' }, unresolvedNode, warningsNode)
        );
      };

      const scanSection = h(Section, {
        id: scanHeadingId,
        title: t('scanTitle'),
        description: t('scanDesc'),
      },
        h('div', { className: 'dsk-card', 'aria-busy': scanning ? 'true' : undefined },
          h('div', { className: 'dsk-subhead' },
            h('h4', { className: 'dsk-card-title' }, t('advancedTitle')),
            h('p', { className: 'dsk-hint' }, t('advancedDesc'))
          ),
          includeDefaultsRow,
          h('div', { className: 'dsk-grid dsk-grid--two' },
            renderListField('customSkillDirs', 'customSkillDirsText', 'customSkillDirs', 'customSkillDirsHint', 2),
            renderListField('scanRoots', 'scanRootsText', 'scanRoots', 'scanRootsHint', 2)
          ),
          h('div', { className: 'dsk-grid dsk-grid--two' },
            renderListField('scanTools', 'scanToolsText', 'scanTools', 'scanToolsHint', 4),
            unresolvedModeField
          ),
          h('div', { className: 'dsk-grid dsk-grid--numbers' }, numericFields),
          h('div', { className: 'dsk-action-row' },
            h('div', { className: 'dsk-inline-actions' },
              h('button', {
                type: 'button',
                className: 'dsk-btn dsk-btn--primary',
                disabled: scanning || refreshing || !canRunDraftActions,
                onClick: handleScan,
              }, scanning ? h('span', { className: 'dsk-btn-inner' }, h(Spinner), t('scanning')) : t(scanResult ? 'scanAgain' : 'scanButton')),
              scanStale ? h('span', { className: 'dsk-hint' }, t('scanStale')) : null,
              !canRunDraftActions ? h('span', { className: 'dsk-hint' }, t('scanBlockedInvalid')) : null
            )
          )
        ),
        scanError
          ? h('div', { className: 'dsk-alert dsk-alert--error', role: 'alert' },
              h('div', { className: 'dsk-alert-body' },
                h('span', { className: 'dsk-alert-title' }, t('scanFailed')),
                h('span', null, scanError)
              ),
              h('button', {
                type: 'button',
                className: 'dsk-btn dsk-btn--outline dsk-btn--sm',
                disabled: scanning || refreshing || !canRunDraftActions,
                onClick: handleScan,
              }, t('retry'))
            )
          : null,
        scanning && !scanResult
          ? h('div', { className: 'dsk-empty' },
              h('div', { className: 'dsk-state-row' }, h(Spinner), h('span', { className: 'dsk-empty-body' }, t('scanning')))
            )
          : null,
        scanResult ? renderScanResults() : null,
        !scanResult && !scanning && !scanError
          ? h('div', { className: 'dsk-empty' },
              h('p', { className: 'dsk-empty-title' }, t('scanIdleTitle')),
              h('p', { className: 'dsk-empty-body' }, t('scanIdleBody'))
            )
          : null
      );

      // Skills + inline preview.
      const renderSkillsEmpty = () => {
        if (!scanResult) {
          return h('div', { className: 'dsk-empty' },
            h('p', { className: 'dsk-empty-title' }, t('skillsEmptyTitle')),
            h('p', { className: 'dsk-empty-body' }, t('skillsEmptyBody')),
            h('div', { className: 'dsk-empty-actions' },
              h('button', {
                type: 'button',
                className: 'dsk-btn dsk-btn--outline dsk-btn--sm',
                disabled: scanning || refreshing || !canRunDraftActions,
                onClick: handleScan,
              }, scanning ? h('span', { className: 'dsk-btn-inner' }, h(Spinner), t('scanning')) : t('scanButton')),
              h('button', {
                type: 'button',
                className: 'dsk-btn dsk-btn--ghost dsk-btn--sm',
                disabled: scanning || refreshing || !canRunDraftActions,
                onClick: handleRefreshSkills,
              }, refreshing ? h('span', { className: 'dsk-btn-inner' }, h(Spinner), t('refreshingSkills')) : t('refreshSkills'))
            )
          );
        }
        return h('div', { className: 'dsk-empty' },
          h('p', { className: 'dsk-empty-title' }, t('skillsNoneTitle')),
          h('p', { className: 'dsk-empty-body' }, t('skillsNoneBody')),
          h('div', { className: 'dsk-empty-actions' },
            h('button', {
                type: 'button',
                className: 'dsk-btn dsk-btn--outline dsk-btn--sm',
                disabled: scanning || refreshing || !canRunDraftActions,
                onClick: handleScan,
            }, scanning ? h('span', { className: 'dsk-btn-inner' }, h(Spinner), t('scanning')) : t('scanAgain'))
          )
        );
      };

      const skillRows = scanResult
        ? scanResult.skills.map((skill, index) => {
            const skillPath = textOf(skill.path);
            const open = Boolean(preview && skillPath.length > 0 && preview.path === skillPath);
            const panelId = uid + '-preview-' + index;
            const tokenCount = Array.isArray(skill.tokens) ? skill.tokens.length : 0;
            const unresolvedCount = Math.max(0, Math.round(numOf(skill.unresolvedCount, 0)));
            const name = textOf(skill.name) || t('unnamedSkill');
            const stale = Boolean(open && preview && preview.status === 'ready' && preview.optionsKey !== previewKeyOf(currentOptionsKey, scanResult && scanResult.cwd));
            return h('div', {
              key: skillPath || ('skill-' + index),
              className: 'dsk-skill' + (open ? ' dsk-skill--open' : ''),
            },
              h('div', { className: 'dsk-skill-head' },
                h('div', { className: 'dsk-skill-title-wrap' },
                  h('strong', { className: 'dsk-skill-name' }, name),
                  badge(skill.dynamic === true ? t('skillDynamic') : t('skillStatic'), skill.dynamic === true ? 'brand' : 'neutral'),
                  badge(skillSourceLabel(skill.source, t), 'neutral')
                ),
                h('button', {
                  type: 'button',
                  className: 'dsk-btn dsk-btn--outline dsk-btn--sm',
                  'aria-expanded': open ? 'true' : 'false',
                  'aria-controls': open ? panelId : undefined,
                  'aria-label': t(open ? 'skillHidePreviewAria' : 'skillPreviewAria', { name }),
                  disabled: skillPath.length === 0 || !canRunDraftActions,
                  onClick: () => handlePreviewClick(skill),
                }, open ? t('skillHidePreview') : t('skillPreview'))
              ),
              h('div', { className: 'dsk-skill-meta' },
                tokenCount > 0
                  ? h('span', { className: 'dsk-muted dsk-small' }, t('skillTokens', { n: tokenCount }))
                  : h('span', { className: 'dsk-muted dsk-small' }, t('skillNoPlaceholders')),
                unresolvedCount > 0
                  ? h('span', { className: 'dsk-unresolved-count' }, t('skillUnresolved', { n: unresolvedCount }))
                  : null,
                skill.error
                  ? h('span', { className: 'dsk-field-error dsk-small' }, t('skillError', { message: skill.error }))
                  : null
              ),
              skillPath.length > 0
                ? h('div', { className: 'dsk-skill-path' },
                    h('span', { className: 'dsk-muted dsk-small' }, t('skillPathLabel') + ':'),
                    h('code', { className: 'dsk-code dsk-break' }, skillPath)
                  )
                : null,
              open
                ? h(PreviewPanel, {
                    t,
                    id: panelId,
                    skill,
                    preview,
                    onRefresh: runPreview,
                    onClose: closePreview,
                    stale,
                    canRun: canRunDraftActions,
                  })
                : null
            );
          })
        : null;

      const skillsSection = h(Section, {
        id: skillsHeadingId,
        title: t('skillsTitle'),
        description: t('skillsDesc'),
        aside: h('div', { className: 'dsk-inline-actions' },
          scanResult
            ? h('span', { className: 'dsk-muted dsk-small' }, t('skillsCount', { n: scanResult.skills.length }))
            : null,
          h('button', {
            type: 'button',
            className: 'dsk-btn dsk-btn--outline dsk-btn--sm',
            disabled: scanning || refreshing || !canRunDraftActions,
            onClick: handleRefreshSkills,
          }, refreshing ? h('span', { className: 'dsk-btn-inner' }, h(Spinner), t('refreshingSkills')) : t('refreshSkills'))
        ),
      },
        skillsNotice
          ? h('div', {
              className: 'dsk-alert ' + (skillsNotice.tone === 'error' ? 'dsk-alert--error' : 'dsk-alert--success'),
              role: skillsNotice.tone === 'error' ? 'alert' : 'status',
            },
              h('div', { className: 'dsk-alert-body' }, h('span', null, skillsNotice.text)),
              h('button', {
                type: 'button',
                className: 'dsk-btn dsk-btn--ghost dsk-btn--sm',
                onClick: () => setSkillsNotice(null),
              }, t('dismissNotice'))
            )
          : null,
        scanResult === null || scanResult.skills.length === 0
          ? renderSkillsEmpty()
          : h('div', { className: 'dsk-skill-list' }, skillRows)
      );

      const footerNode = h('div', { className: 'dsk-footer' },
        h('span', { className: 'dsk-muted dsk-small' }, dirty ? t('statusDirty') + ' · ' + t('dirtyLeaveHint') : t('statusClean')),
        h('div', { className: 'dsk-inline-actions' },
          h('button', {
            type: 'button',
            className: 'dsk-btn dsk-btn--outline',
            disabled: !editable || !dirty,
            onClick: handleReset,
          }, t('reset')),
          h('button', {
            type: 'button',
            className: 'dsk-btn dsk-btn--primary',
            disabled: !editable || !dirty,
            onClick: handleSave,
          }, saving ? h('span', { className: 'dsk-btn-inner' }, h(Spinner), t('saving')) : t('save'))
        )
      );

      const syntaxRows = [
        ['{{tool:python}}', t('syntaxTool')],
        ['{{path:toolchain}}', t('syntaxPath')],
        ['{{greeting}}', t('syntaxText')],
        ['{{env:NAME}}', t('syntaxEnv')],
        ['{{probe:git-head}}', t('syntaxProbe')],
        ['{{workspace}}', t('syntaxBuiltin')],
        ['{{env:TOOLCHAIN|fallback}}', t('syntaxFallback')],
        ['{{#if:os=Windows}} … {{else}} … {{/if}}', t('syntaxCondition')],
        ['\\{{tool:python}}', t('syntaxEscape')],
      ];
      const syntaxCard = h('div', { className: 'dsk-card dsk-syntax' },
        h('details', {
          className: 'dsk-syntax-details',
          open: syntaxOpen,
          onToggle: (event) => {
            const next = Boolean(event && event.currentTarget && event.currentTarget.open);
            setSyntaxOpen(next);
          },
        },
          h('summary', { className: 'dsk-syntax-summary' }, t('syntaxTitle')),
          h('p', { className: 'dsk-syntax-intro' }, t('syntaxIntro')),
          h('div', { className: 'dsk-syntax-grid' },
            syntaxRows.map(([example, description], index) => h('div', { className: 'dsk-syntax-row', key: 'syntax-' + index },
              h('code', { className: 'dsk-code' }, example),
              h('span', null, description)
            ))
          ),
          h('p', { className: 'dsk-hint dsk-syntax-more' }, t('syntaxMore'))
        )
      );

      return h('div', { className: 'dsk-root', ref: rootRef },
        h('style', { key: 'dsk-style' }, CSS),
        headerNode,
        !writable
          ? h('div', { className: 'dsk-banner' }, h('span', null, t('readOnlyBanner')))
          : null,
        accepted.enabled === false
          ? h('div', { className: 'dsk-banner' }, h('span', null, t('disabledNotice')))
          : null,
        notice && notice.tone === 'error'
          ? h('div', { className: 'dsk-alert dsk-alert--error', role: 'alert' },
              h('div', { className: 'dsk-alert-body' }, h('span', null, notice.text)),
              h('button', {
                type: 'button',
                className: 'dsk-btn dsk-btn--ghost dsk-btn--sm',
                onClick: () => setNotice(null),
              }, t('dismissNotice'))
            )
          : null,
        syntaxCard,
        bindingsSection,
        scanSection,
        skillsSection,
        footerNode
      );
    }

    /** Fallback form so a missing configForms service still renders the error state. */
    function createUnavailableForm() {
      const snapshot = {
        status: 'unavailable',
        value: undefined,
        base: undefined,
        user: undefined,
        revision: undefined,
        writable: false,
      };
      return {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        mutate: async () => false,
        set: async () => false,
        unset: async () => false,
      };
    }

    // ── plugin entry ──────────────────────────────────────────────────────
    function apply(ctx) {
      const locale = ctx.locale || (typeof ctx.get === 'function' ? ctx.get('locale') : undefined);
      const slots = ctx.slots || (typeof ctx.get === 'function' ? ctx.get('slots') : undefined);
      const configForms = ctx.configForms || (typeof ctx.get === 'function' ? ctx.get('configForms') : undefined);
      const runEffect = (fn, label) => {
        if (typeof ctx.effect === 'function') ctx.effect(fn, label);
        else fn();
      };

      if (!locale || typeof locale.register !== 'function' || typeof locale.bind !== 'function') {
        if (ctx.logger && typeof ctx.logger.warn === 'function') {
          ctx.logger.warn('dynamic-skills: Client locale service is unavailable; the settings page was not registered.');
        }
        return;
      }

      let form = null;
      try {
        form = configForms && typeof configForms.get === 'function' ? configForms.get(SECTION_ID) : null;
      } catch (error) {
        form = null;
        if (ctx.logger && typeof ctx.logger.warn === 'function') {
          ctx.logger.warn('dynamic-skills: could not open the configuration form: ' + (error && error.message ? error.message : String(error)));
        }
      }
      if (!form || typeof form.getSnapshot !== 'function' || typeof form.subscribe !== 'function') {
        form = createUnavailableForm();
      }

      runEffect(() => locale.register(LOCALE_NS, { en: EN, zh: ZH }), 'dynamic-skills: dictionaries');
      const t = locale.bind(LOCALE_NS);

      if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
        if (ctx.logger && typeof ctx.logger.warn === 'function') {
          ctx.logger.warn('dynamic-skills: Client slot service is unavailable; the settings page was not registered.');
        }
        return;
      }

      runEffect(
        () => slots.inject('settings.section', () => slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: SECTION_ORDER,
          label: () => t('navLabel'),
          locale: LOCALE_NS,
          inject: () => ({ form, hooks: { config: form } }),
        }, DynamicSkillsSection)),
        'dynamic-skills: settings section'
      );

      runEffect(
        () => slots.inject('settings.section.icon', () => slots.register({
          name: 'settings.section.icon',
          id: SECTION_ID,
          order: SECTION_ORDER,
          label: () => t('navLabel'),
        }, DynamicSkillsIcon)),
        'dynamic-skills: settings icon'
      );
    }

    return { inject: ['slots', 'locale', 'configForms'], apply };
  },
});
