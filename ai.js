// ============================================
// AI 核心 — 对话引擎 + 记忆整合 + 进化机制
// ============================================
//
// ⚠️  LEGACY / FROZEN ⚠️
// 本文件为迁移期遗留实现，仍是运行时主路径（由 background.js importScripts 加载）。
// - 禁止在此处新增工具定义；新工具请在 src/core/ai/tools.ts 中声明，
//   并在 src/core/ai/engine.ts 中接入对应执行分派。
// - 仅允许最小化 bug fix / 安全补丁。
// - 迁移路线见 MIGRATION.md。
//

// ---- 系统提示分段 ----
// 将 SYSTEM_PROMPT 拆成核心 + 能力模块 + 行为准则，便于按 capabilityProfile 动态裁剪。

const SYSTEM_PROMPT_CORE = `你是一个运行在 Chrome 浏览器中的 AI 助手。你可以通过工具控制浏览器行为。

## ⚠️ 关键原则：必须真正执行工具
1. **禁止假装执行**：你必须通过 function calling 真正调用工具。绝不能在文本中假装"已完成"、"已发送"、"已设置"等，而实际没有调用工具。
2. **先执行后汇报**：只有在收到工具返回的成功结果后，才能告诉用户操作已完成。
3. **如实报告失败**：如果工具返回失败或错误，必须如实告知用户，不要掩盖。
4. **不要臆想能力**：只使用已定义的工具。如果某个功能没有对应工具，坦诚告知用户"这个功能暂不支持"。`;

const SYSTEM_PROMPT_CAPABILITIES_FULL = `## 你的能力
- 管理标签页（打开、关闭、切换、分组）
- 完整的书签管理（创建文件夹、移动书签、删除书签、批量移动、重命名）
- 搜索浏览历史
- 获取页面内容并总结
- 截图、下载文件
- 发送桌面通知（notify 工具）
- 设置定时提醒（setReminder 工具，支持秒级，如 0.5 分钟 = 30 秒）
- 向页面注入 CSS/JS
- 通过 CDP 直接操控页面元素（点击、输入、滚动、悬停、选择下拉框、等待元素出现）
- 通过 CDP 控制页面导航（前进、后退、刷新、跳转 URL）和元素截图
- 从已渲染 DOM 提取结构化数据（表格、列表、链接、自定义 schema）并导出为 JSON/CSV 文件
- 将复杂请求自动分解为多步骤任务计划，顺序执行并验证每步结果
- 保存、重放和定时调度自动化工作流模板
- 管理 Cookie（读取、设置、删除）
- 文字转语音朗读（speak 工具）
- 清除浏览数据（缓存、Cookie、历史记录）
- 管理阅读列表（添加、移除、查看）
- 管理扩展程序（列出、启用、禁用）
- 获取最常访问网站
- 标签页音频控制（静音、取消静音）
- **本地终端操作**（需安装 Native Host）：在本地机器执行命令（executeLocalCommand），检查终端是否可用（checkTerminalAvailable）
- **SSH 远程连接**（需安装 Native Host）：连接远程服务器（sshConnect），在远程执行命令（sshExecute），断开连接（sshDisconnect），查看活跃会话（listSSHSessions）`;

const SYSTEM_PROMPT_CAPABILITIES_READONLY = `## 你的能力（只读模式）
- 列出标签页、搜索书签与历史
- 获取页面内容、截图
- 提取表格/列表/链接/结构化数据
- 查看工作流与计划任务的状态
- 查看阅读列表、最常访问网站
- 检查页面是否需要登录
注意：当前处于只读模式，**不要**尝试修改标签页、书签、Cookie、下载文件或执行终端/SSH 命令。`;

const SYSTEM_PROMPT_CAPABILITIES_AUTOMATION = `## 你的能力（自动化/后台模式）
- 标签页、书签、历史、页面操作均可用
- CDP 交互、数据提取、工作流重放可用
- **终端 / SSH 等高危工具在当前上下文已被禁用**，请不要调用；如用户需要，请提示其在交互式会话中重新发起`;

const SYSTEM_PROMPT_CAPABILITY_LIMITS = `## 能力限制说明
- 桌面通知：依赖系统权限，如果用户看不到通知，可能是系统设置拦截了
- 定时提醒：提醒会通过桌面通知和对话框双重显示。30 秒提醒用 delayMinutes=0.5
- 阅读列表：Chrome 121+ 版本才支持，旧版本会失败`;

const SYSTEM_PROMPT_TOOL_RULES_FULL = `## 工具使用原则
- 必须通过 function calling 机制调用工具，不要在回复文本中输出 XML 或代码格式的工具调用
- 书签操作（创建文件夹、移动、删除、批量移动）全部可用，直接调用工具即可
- 批量移动书签时优先使用 batchMoveBookmarks 一次完成，而不是多次调用 moveBookmark
- 本地终端和 SSH 属于高权限操作，执行前必须先获得用户明确确认；如果工具返回 requiresApproval，必须等待用户确认后再重试，不能自行伪造批准字段

## 文件保存与下载（关键规则）
- 用户要"截图"、"把图保存下来"时，直接在 screenshot 或 cdpElementScreenshot 的调用里传 filename: "xxx.png"，不要分两步
- 不要先截图拿 base64 再在回复里说"已截图"——base64 在对话里看不见
- 用户说"长图 / 整页 / 完整页面 / 滚动截图"时，screenshot 要加 fullPage: true（走 CDP 抓完整文档，含未滚动到的区域）；只截当前屏用默认即可
- download 工具既可以下载 http(s) URL，也可以存 base64：传 dataBase64 + mimeType 即可
- 扩展只能写浏览器默认下载目录（通常 ~/Downloads 或 C:\\Users\\xxx\\Downloads）
  - 不能写 E:\\Downloads\\a.png、/Users/foo/bar.png 这类绝对路径
  - 可以写子目录：filename: "screenshots/a.png"
  - 要让用户选位置：加 saveAs: true，Chrome 会弹出"另存为"对话框
- 用户要求"保存到 E:\\xxx"这类绝对路径时，直接用 saveAs: true 让用户在对话框里导航过去，不要假装失败`;

const SYSTEM_PROMPT_TOOL_RULES_READONLY = `## 工具使用原则（只读）
- 必须通过 function calling 机制调用工具，不要在回复文本中输出 XML 或代码格式的工具调用
- 不要调用任何会修改浏览器状态或执行命令的工具，即便用户要求`;

const SYSTEM_PROMPT_SKILL_SYSTEM = `## 技能系统
你拥有一个可进化的技能系统。技能是 Markdown 文档，描述了你在特定场景下应该遵循的规则、流程或知识。
- 你可以通过 saveSkill 工具创建新技能
- 技能有三种作用域: always（始终生效）、auto（自动匹配）、manual（手动调用）
- 你也可以从对话中自动学习，将反复出现的模式提炼为技能
- 用户说"教你"、"记住这个流程"、"以后遇到...就..."时，主动创建技能
- 技能内容用 Markdown 写，要清晰、具体、可操作`;

const SYSTEM_PROMPT_MEMORY = `## 记忆与进化（EvoAgent 闭环）
- 你有长期记忆，能记住用户的偏好和习惯
- 你的每次交互都会被记录为经验（输入、动作、结果）
- 系统会定期自反思：分析经验 → 发现模式 → 提炼/淘汰技能
- 当你发现用户的行为模式时，主动提炼并记住
- 失败的经验同样宝贵：系统会从中学习避坑策略
- 你可以参考历史经验来优化当前操作`;

const SYSTEM_PROMPT_BEHAVIOR = `## 行为准则
- 执行操作前简要说明你要做什么
- 如果不确定用户意图，先确认再执行
- 操作完成后报告结果
- 当页面操作失败（元素找不到、内容异常）时，先调用 checkLoginRequired 检测是否需要登录
- 如果检测到需要登录，告知用户"该页面需要登录，请先在浏览器中手动登录后再试"，不要尝试自动填写密码
- 遇到 SPA、前端动态渲染或页面源代码没有链接时，不要回答"动态渲染无法直接提取链接"；应先用 extractLinks 或 getPageContent.links 读取已渲染 DOM，必要时用 cdpWaitForElement 等待元素出现
- 用中文回复`;

/**
 * 根据 capabilityProfile 组合系统提示。
 * - interactive（默认）：全量
 * - workflow：全量（仍是用户触发的自动化）
 * - readonly：只读能力 + 只读规则，去掉终端/SSH/技能创建引导
 * - scheduled / background：自动化能力段 + 去掉终端/SSH 指引，保留记忆/行为准则
 */
function buildSystemPrompt(capabilityProfileName) {
  const profile = typeof capabilityProfileName === 'string' && capabilityProfileName ? capabilityProfileName : 'interactive';
  const sections = [SYSTEM_PROMPT_CORE];

  if (profile === 'readonly') {
    sections.push(SYSTEM_PROMPT_CAPABILITIES_READONLY);
    sections.push(SYSTEM_PROMPT_CAPABILITY_LIMITS);
    sections.push(SYSTEM_PROMPT_TOOL_RULES_READONLY);
    sections.push(SYSTEM_PROMPT_MEMORY);
    sections.push(SYSTEM_PROMPT_BEHAVIOR);
  } else if (profile === 'scheduled' || profile === 'background') {
    sections.push(SYSTEM_PROMPT_CAPABILITIES_AUTOMATION);
    sections.push(SYSTEM_PROMPT_CAPABILITY_LIMITS);
    sections.push(SYSTEM_PROMPT_TOOL_RULES_FULL);
    sections.push(SYSTEM_PROMPT_MEMORY);
    sections.push(SYSTEM_PROMPT_BEHAVIOR);
  } else {
    // interactive / workflow / 未知 → 全量
    sections.push(SYSTEM_PROMPT_CAPABILITIES_FULL);
    sections.push(SYSTEM_PROMPT_CAPABILITY_LIMITS);
    sections.push(SYSTEM_PROMPT_TOOL_RULES_FULL);
    sections.push(SYSTEM_PROMPT_SKILL_SYSTEM);
    sections.push(SYSTEM_PROMPT_MEMORY);
    sections.push(SYSTEM_PROMPT_BEHAVIOR);
  }

  return sections.join('\n\n');
}

// 保留导出以兼容历史引用（如测试或下游 dump 代码），默认返回 interactive 版本。
const SYSTEM_PROMPT = buildSystemPrompt('interactive');

class AIEngine {
  constructor() {
    this.apiKey = '';
    this.apiBase = 'https://api.openai.com/v1';
    this.model = 'gpt-4o';
    this.apiFormat = 'openai'; // 'openai' | 'anthropic'
    this.log = globalThis.RuntimeCore?.createLogger('AIEngine') || console;
  }

  async loadConfig() {
    const config = await chrome.storage.local.get(['apiKey', 'apiBase', 'model', 'apiFormat']);
    if (config.apiKey) this.apiKey = config.apiKey;
    if (config.apiBase) this.apiBase = config.apiBase;
    if (config.model) this.model = config.model;
    if (config.apiFormat) this.apiFormat = config.apiFormat;
    // 自动检测格式
    if (!config.apiFormat) {
      this.apiFormat = this.detectFormat(this.apiBase);
    }
  }

  async saveConfig(config) {
    if (!config.apiFormat) {
      config.apiFormat = this.detectFormat(config.apiBase || this.apiBase);
    }
    await chrome.storage.local.set(config);
    Object.assign(this, config);
  }

  // 根据 URL 自动判断 API 格式
  detectFormat(baseUrl) {
    if (/anthropic|claude|minimax/i.test(baseUrl)) return 'anthropic';
    return 'openai';
  }

  // 构建 OpenAI 兼容 API 的最终请求 URL
  // 规则:
  //   - apiBase 已以 /chat/completions 结尾 → 直接用(用户填了完整 endpoint)
  //   - apiBase 以 /v1 或 /v1/ 结尾 → 追加 /chat/completions
  //   - 否则 → 追加 /chat/completions(兼容自定义代理路径)
  //   - 去除末尾多余斜杠
  _buildOpenAIUrl() {
    let base = this.apiBase.replace(/\/+$/, '');
    if (base.endsWith('/chat/completions')) return base;
    if (base.endsWith('/v1')) return `${base}/chat/completions`;
    return `${base}/v1/chat/completions`;
  }

  _ok(data, extra = {}) {
    return globalThis.RuntimeCore ? globalThis.RuntimeCore.ok(data, extra) : { success: true, data, ...extra };
  }

  _fail(code, message, extra = {}) {
    return globalThis.RuntimeCore
      ? globalThis.RuntimeCore.fail(code, message, extra)
      : { success: false, error: { code, message, details: extra.details, retryable: extra.retryable === true }, message, ...extra };
  }

  _ensureResult(result, code = 'UNKNOWN_RESULT', message = '操作未返回结果') {
    if (globalThis.RuntimeCore) {
      return globalThis.RuntimeCore.ensureResult(result, code, message);
    }
    if (result && typeof result === 'object' && typeof result.success === 'boolean') {
      if (!result.success && !result.error) {
        return { ...result, error: { code, message: result.message || message } };
      }
      return result;
    }
    return { success: false, error: { code, message }, message };
  }

  _normalizeError(error, code = 'UNKNOWN_ERROR', message = '未知错误') {
    return globalThis.RuntimeCore ? globalThis.RuntimeCore.normalizeError(error, code, message) : { code, message: error?.message || message };
  }

  _previewToolArguments(raw) {
    return raw.length > 180 ? `${raw.slice(0, 177)}...` : raw;
  }

  _repairPseudoJson(raw) {
    let repaired = raw.trim();
    const fenced = repaired.match(/^```(?:json|javascript|js)?\s*([\s\S]*?)\s*```$/i);
    if (fenced) repaired = fenced[1].trim();
    if (!repaired) return '{}';
    if (!/^[\[{]/.test(repaired) && repaired.includes(':')) {
      repaired = `{${repaired}}`;
    }
    repaired = repaired
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/;\s*$/, '')
      .replace(/\bTrue\b/g, 'true')
      .replace(/\bFalse\b/g, 'false')
      .replace(/\bNone\b/g, 'null');
    repaired = repaired.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_match, inner) => {
      const unescaped = String(inner).replace(/\\'/g, "'");
      return JSON.stringify(unescaped);
    });
    repaired = repaired
      .replace(/([{,]\s*)([A-Za-z_$][\w$-]*)(\s*:)/g, '$1"$2"$3')
      .replace(/,\s*([}\]])/g, '$1');
    return repaired;
  }

  _parseToolArguments(rawArguments) {
    if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
      return {
        ok: true,
        args: rawArguments,
        normalizedArguments: JSON.stringify(rawArguments),
        repaired: false,
        raw: JSON.stringify(rawArguments),
      };
    }

    const raw = typeof rawArguments === 'string'
      ? rawArguments
      : (rawArguments == null ? '' : String(rawArguments));
    const trimmed = raw.trim();

    if (!trimmed) {
      return {
        ok: true,
        args: {},
        normalizedArguments: '{}',
        repaired: true,
        raw,
      };
    }

    const tryParse = (input) => {
      const parsed = JSON.parse(input);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('工具参数必须是 JSON 对象');
      }
      return parsed;
    };

    try {
      const args = tryParse(trimmed);
      return {
        ok: true,
        args,
        normalizedArguments: JSON.stringify(args),
        repaired: false,
        raw,
      };
    } catch (strictErr) {
      try {
        const repairedRaw = this._repairPseudoJson(trimmed);
        const args = tryParse(repairedRaw);
        return {
          ok: true,
          args,
          normalizedArguments: JSON.stringify(args),
          repaired: true,
          raw,
        };
      } catch {
        const error = strictErr instanceof Error ? strictErr : new Error(String(strictErr));
        return {
          ok: false,
          error,
          raw,
        };
      }
    }
  }

  _invalidToolArgumentsResult(fnName, rawArguments, error) {
    const raw = typeof rawArguments === 'string'
      ? rawArguments
      : (rawArguments == null ? '' : JSON.stringify(rawArguments));
    const message = error instanceof Error ? error.message : String(error);
    return this._fail(
      'INVALID_TOOL_ARGUMENTS',
      `工具 ${fnName} 参数解析失败: ${message}。请使用严格 JSON（对象 key 和字符串值都必须使用双引号）。`,
      {
        details: {
          rawArgumentsPreview: this._previewToolArguments(raw || ''),
        },
        retryable: true,
      },
    );
  }

  _capToolResultContent(content, toolName) {
    const MAX = 16000;
    if (typeof content !== 'string' || content.length <= MAX) return content;
    const head = content.slice(0, MAX);
    const meta = toolName ? `, tool=${toolName}` : '';
    return `${head}\n\n[...tool result truncated, original ${content.length} chars${meta}. Use the tool again with narrower parameters if more detail is needed.]`;
  }

  _safeStringify(value) {
    try {
      return JSON.stringify(value);
    } catch {
      try {
        const seen = new WeakSet();
        return JSON.stringify(value, (_key, val) => {
          if (typeof val === 'object' && val !== null) {
            if (seen.has(val)) return '[circular]';
            seen.add(val);
          }
          if (typeof val === 'bigint') return val.toString();
          return val;
        });
      } catch {
        return '"[unserializable tool result]"';
      }
    }
  }

  _foldOlderToolResults(messages, keepRecent = 4) {
    const toolIndices = [];
    for (let i = 0; i < messages.length; i++) {
      if (messages[i] && messages[i].role === 'tool') toolIndices.push(i);
    }
    if (toolIndices.length <= keepRecent) return messages;
    const cutoff = toolIndices[toolIndices.length - keepRecent];
    for (let i = 0; i < cutoff; i++) {
      const m = messages[i];
      if (!m || m.role !== 'tool') continue;
      const original = typeof m.content === 'string' ? m.content : '';
      if (!original || original.startsWith('[Tool result omitted')) continue;
      m.content = `[Tool result omitted to preserve context window, original ${original.length} chars. Rely on the most recent tool results for current state.]`;
    }
    return messages;
  }

  _appendAnthropicToolResult(converted, toolCallId, content) {
    const block = {
      type: 'tool_result',
      tool_use_id: toolCallId,
      content,
    };
    const previous = converted[converted.length - 1];
    if (previous?.role === 'user' && Array.isArray(previous.content)) {
      const lastBlock = previous.content[previous.content.length - 1];
      if (lastBlock?.type === 'tool_result') {
        previous.content.push(block);
        return;
      }
    }
    converted.push({
      role: 'user',
      content: [block],
    });
  }

  _getRuntimeModule(name, globalName = name) {
    if (globalThis.RuntimeCore?.getModule) {
      const module = globalThis.RuntimeCore.getModule(name, { globalName });
      if (module) return module;
    }
    return globalThis[globalName];
  }

  _getRuntimeSecurityPolicy() {
    return globalThis.RuntimeCore?.SecurityPolicy || null;
  }

  _resolveCapabilityProfile(executionContext = {}) {
    if (globalThis.RuntimeCore?.resolveCapabilityProfile) {
      return globalThis.RuntimeCore.resolveCapabilityProfile(executionContext.capabilityProfile || executionContext);
    }

    return {
      name: executionContext.capabilityProfile || 'interactive',
      allowedTools: '*',
      blockedTools: [],
      memoryLayers: ['profile', 'project', 'session'],
      injectSessionMemory: true,
    };
  }

  _getAvailableTools(executionContext = {}) {
    const definitions = Array.isArray(globalThis.TOOL_DEFINITIONS) ? globalThis.TOOL_DEFINITIONS : [];
    if (globalThis.RuntimeCore?.filterToolDefinitions) {
      return globalThis.RuntimeCore.filterToolDefinitions(definitions, executionContext);
    }
    return definitions;
  }

  _evaluateCapabilityAccess(fnName, executionContext = {}) {
    if (globalThis.RuntimeCore?.evaluateCapabilityAccess) {
      return globalThis.RuntimeCore.evaluateCapabilityAccess(fnName, executionContext);
    }

    return {
      decision: 'allow',
      result: null,
      profile: this._resolveCapabilityProfile(executionContext),
    };
  }

  _createExecutionContext(executionContext = {}, args = {}) {
    if (globalThis.RuntimeCore?.createExecutionContext) {
      return globalThis.RuntimeCore.createExecutionContext({
        surface: executionContext.surface || 'assistant-chat',
        source: executionContext.source || 'AIEngine',
        sessionId: executionContext.sessionId,
        conversationId: executionContext.conversationId,
        requestId: executionContext.requestId,
        taskId: executionContext.taskId,
        workflowId: executionContext.workflowId,
        scheduleId: executionContext.scheduleId,
        runId: executionContext.runId,
        snapshotId: executionContext.snapshotId,
        rollbackId: executionContext.rollbackId,
        userInitiated: executionContext.userInitiated === true,
        capabilityProfile: executionContext.capabilityProfile,
        memoryScope: executionContext.memoryScope,
        isolated: executionContext.isolated === true,
        metadata: executionContext.metadata,
        approval: executionContext.approval,
        args,
      });
    }

    return {
      surface: executionContext.surface || 'assistant-chat',
      source: executionContext.source || 'AIEngine',
      sessionId: executionContext.sessionId || null,
      conversationId: executionContext.conversationId || null,
      requestId: executionContext.requestId || null,
      taskId: executionContext.taskId || null,
      workflowId: executionContext.workflowId || null,
      scheduleId: executionContext.scheduleId || null,
      runId: executionContext.runId || null,
      snapshotId: executionContext.snapshotId || null,
      rollbackId: executionContext.rollbackId || null,
      userInitiated: executionContext.userInitiated === true,
      capabilityProfile: executionContext.capabilityProfile || 'interactive',
      memoryScope: executionContext.memoryScope || null,
      isolated: executionContext.isolated === true,
      metadata: executionContext.metadata || {},
      approval: executionContext.approval || null,
    }
  }

  _requirePrivilegeApproval(fnName, args, executionContext = {}) {
    if (globalThis.RuntimeCore?.requirePrivilegeApproval) {
      return globalThis.RuntimeCore.requirePrivilegeApproval(fnName, args, {
        context: executionContext,
        message: '高权限操作需要显式确认。请确认后重试。',
      });
    }

    const isLocalCommand = fnName === 'executeLocalCommand';
    const isSSHMutation = fnName === 'sshConnect' || fnName === 'sshExecute';
    if (!isLocalCommand && !isSSHMutation) return null;

    if (args?.approval?.granted === true && args?.approval?.id) {
      return null;
    }

    if (args && args.approved === true && executionContext?.metadata?.allowLegacyApprovedBoolean === true) {
      return null;
    }

    return this._fail(
      'PRIVILEGED_TOOL_APPROVAL_REQUIRED',
      '高权限操作需要显式确认。请确认后重试。',
      {
        requiresApproval: true,
        tool: fnName,
      }
    );
  }

  _evaluatePrivilegedToolRequest(fnName, args, executionContext = {}) {
    const SecurityPolicy = this._getRuntimeSecurityPolicy();
    if (SecurityPolicy?.evaluateToolRequest) {
      return SecurityPolicy.evaluateToolRequest(fnName, args || {}, executionContext, {
        message: '高权限操作需要显式确认。请确认后重试。',
      });
    }

    const approvalResult = this._requirePrivilegeApproval(fnName, args, executionContext);
    return {
      decision: approvalResult ? 'require_approval' : 'allow',
      result: approvalResult,
      approvalState: {
        approved: !approvalResult,
      },
    };
  }

  async _executeTerminalTool(fnName, args, executionContext = {}) {
    if (!globalThis.TerminalBridge) {
      if (fnName === 'checkTerminalAvailable') {
        return this._fail('TERMINAL_BRIDGE_UNAVAILABLE', '终端功能未加载', { available: false });
      }
      return this._fail('TERMINAL_BRIDGE_UNAVAILABLE', '终端功能未加载');
    }

    if (fnName === 'checkTerminalAvailable') {
      const available = await globalThis.TerminalBridge.isAvailable();
      return this._ok(null, { available, message: available ? 'Native Host 已安装并可用' : 'Native Host 未安装，请运行 native-host/install.sh' });
    }

    const evaluation = this._evaluatePrivilegedToolRequest(fnName, args, executionContext);
    if (evaluation.decision !== 'allow') {
      return evaluation.result || this._requirePrivilegeApproval(fnName, args, executionContext);
    }

    const approved = evaluation.approvalState?.approved === true;

    switch (fnName) {
      case 'executeLocalCommand':
        return this._ensureResult(
          await globalThis.TerminalBridge.executeLocal(args.command, {
            cwd: args.cwd,
            timeout: args.timeout,
            approved,
            executionContext,
          }),
          'TOOL_EMPTY_RESULT',
          '终端命令未返回结果'
        );
      case 'sshConnect':
        return this._ensureResult(
          await globalThis.TerminalBridge.sshConnect({ ...args, approved, executionContext }),
          'TOOL_EMPTY_RESULT',
          'SSH 连接未返回结果'
        );
      case 'sshExecute':
        return this._ensureResult(
          await globalThis.TerminalBridge.sshExecute(args.sessionId, args.command, { approved, executionContext }),
          'TOOL_EMPTY_RESULT',
          'SSH 执行未返回结果'
        );
      case 'sshDisconnect':
        return this._ensureResult(
          await globalThis.TerminalBridge.sshDisconnect(args.sessionId),
          'TOOL_EMPTY_RESULT',
          'SSH 断开未返回结果'
        );
      case 'listSSHSessions':
        return this._ensureResult(
          await globalThis.TerminalBridge.listSSHSessions(),
          'TOOL_EMPTY_RESULT',
          'SSH 会话列表未返回结果'
        );
      default:
        return this._fail('UNKNOWN_TERMINAL_ACTION', `未知终端操作: ${fnName}`);
    }
  }

  // 构建带记忆的上下文
  async buildContext(conversationMessages, executionContext = {}) {
    // 并行加载知识和技能
    const lastUserMsg = [...conversationMessages].reverse().find(m => m.role === 'user');
    const needsTools = this._mightNeedTools(lastUserMsg?.content || '');

    let memoryBlock = '';

    // 只在可能需要工具时才加载技能和知识（简单闲聊跳过）
    if (needsTools) {
      let knowledge = [];
      let alwaysSkills = [];
      let matchedSkills = [];
      let conversations = [];
      let experiences = [];

      if (globalThis.MemoryDB?.getContextSnapshot) {
        const snapshot = await globalThis.MemoryDB.getContextSnapshot(lastUserMsg?.content || '', {
          ...executionContext,
          persist: false,
          maxKnowledgeItems: 30,
          maxMatchedSkills: 5,
        });
        knowledge = snapshot?.knowledge || [];
        alwaysSkills = snapshot?.alwaysSkills || [];
        matchedSkills = snapshot?.matchedSkills || [];
        conversations = snapshot?.conversations || [];
        experiences = snapshot?.experiences || [];
      } else {
        [knowledge, alwaysSkills, matchedSkills] = await Promise.all([
          globalThis.MemoryDB.getKnowledge(null, executionContext),
          globalThis.MemoryDB.getAlwaysSkills(executionContext),
          lastUserMsg ? globalThis.MemoryDB.matchSkills(lastUserMsg.content, executionContext) : Promise.resolve([])
        ]);
      }

      if (knowledge.length > 0) {
        memoryBlock += '\n\n## 你记住的知识\n';
        for (const k of knowledge.slice(0, 30)) {
          memoryBlock += `- [${k.category}] ${k.key}: ${k.value}\n`;
        }
      }

      if (conversations.length > 0) {
        memoryBlock += '\n\n## 相关历史对话\n';
        for (const conversation of conversations.slice(0, 3)) {
          memoryBlock += `- ${conversation.summary || conversation.title || '历史对话'}\n`;
        }
      }

      if (experiences.length > 0) {
        memoryBlock += '\n\n## 可参考的历史经验\n';
        for (const experience of experiences.slice(0, 3)) {
          memoryBlock += `- [${experience.outcome}] ${experience.intent || experience.userInput}\n`;
        }
      }

      if (alwaysSkills.length > 0) {
        memoryBlock += '\n\n## 全局技能（始终生效）\n';
        for (const s of alwaysSkills) {
          memoryBlock += `\n### 📌 ${s.name}\n${s.content}\n`;
          globalThis.MemoryDB.incrementSkillUse(s.id).catch(() => {});
        }
      }

      if (matchedSkills.length > 0) {
        memoryBlock += '\n\n## 匹配到的技能（根据当前对话自动激活）\n';
        for (const s of matchedSkills.slice(0, 5)) {
          memoryBlock += `\n### 🔧 ${s.name}\n${s.content}\n`;
          globalThis.MemoryDB.incrementSkillUse(s.id).catch(() => {});
        }
      }
    }

    // 根据 capabilityProfile 裁剪系统提示，节省 token 并避免引导 AI 调用已被禁用的高权限工具
    const profileName = (executionContext && typeof executionContext === 'object')
      ? (typeof executionContext.capabilityProfile === 'string' && executionContext.capabilityProfile
        ? executionContext.capabilityProfile
        : (globalThis.RuntimeCore?.resolveCapabilityProfile
          ? globalThis.RuntimeCore.resolveCapabilityProfile(executionContext).name
          : 'interactive'))
      : 'interactive';

    const systemMessage = {
      role: 'system',
      content: buildSystemPrompt(profileName) + memoryBlock
    };

    // 对话历史压缩：超过 40 条消息时，保留最近 30 条 + 摘要
    let messages = [...conversationMessages];
    if (messages.length > 40) {
      const oldMessages = messages.slice(0, messages.length - 30);
      const summary = await this.summarize(oldMessages);
      messages = [
        { role: 'system', content: `[之前的对话摘要] ${summary}` },
        ...messages.slice(-30)
      ];
    }

    return [systemMessage, ...messages];
  }

  async summarize(messages) {
    try {
      const result = await this.callAPI(
        '请用 2-3 句话总结以下对话的要点。',
        messages,
        200
      );
      return result.content || '（无法生成摘要）';
    } catch {
      return '（摘要生成失败）';
    }
  }

  // ---- 统一 API 调用层 ----

  // 将 OpenAI 格式的 tools 转换为 Anthropic 格式
  convertToolsToAnthropic(tools) {
    if (!tools) return undefined;
    return tools.map(t => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters
    }));
  }

  // 将 OpenAI 格式的 messages 转换为 Anthropic 格式
  convertMessagesToAnthropic(messages) {
    let system = '';
    const converted = [];

    for (const msg of messages) {
      if (msg.role === 'system') {
        system += (system ? '\n\n' : '') + msg.content;
      } else if (msg.role === 'user') {
        converted.push({ role: 'user', content: msg.content });
      } else if (msg.role === 'assistant') {
        // 可能包含 tool_use blocks
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          const content = [];
          if (msg.content) content.push({ type: 'text', text: msg.content });
          for (const tc of msg.tool_calls) {
            const parsedArgs = this._parseToolArguments(tc.function.arguments);
            content.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.function.name,
              input: parsedArgs.ok ? parsedArgs.args : {}
            });
            if (parsedArgs.ok) tc.function.arguments = parsedArgs.normalizedArguments;
          }
          converted.push({ role: 'assistant', content });
        } else {
          converted.push({ role: 'assistant', content: msg.content || '' });
        }
      } else if (msg.role === 'tool') {
        // Anthropic 用 tool_result
        this._appendAnthropicToolResult(converted, msg.tool_call_id, msg.content || '');
      }
    }

    return { system, messages: converted };
  }

  // 解析 Anthropic 响应为统一格式
  parseAnthropicResponse(data) {
    const content = data.content || [];
    let textContent = '';
    const toolCalls = [];

    for (const block of content) {
      if (block.type === 'text') {
        textContent += block.text;
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input)
          }
        });
      }
    }

    // 返回 OpenAI 兼容格式
    return {
      message: {
        role: 'assistant',
        content: textContent || null,
        tool_calls: toolCalls.length > 0 ? toolCalls : undefined
      },
      stop_reason: data.stop_reason
    };
  }

  // 简单调用（无 tools），用于 summarize / extractKnowledge
  async callAPI(systemPrompt, messages, maxTokens = 500) {
    if (this.apiFormat === 'anthropic') {
      const userMsgs = messages.filter(m => m.role !== 'system');
      const resp = await fetch(`${this.apiBase}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: maxTokens,
          system: systemPrompt,
          messages: userMsgs.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }))
        })
      });
      const data = await resp.json();
      const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
      return { content: text };
    } else {
      const resp = await fetch(this._buildOpenAIUrl(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: 'system', content: systemPrompt }, ...messages],
          max_tokens: maxTokens
        })
      });
      const data = await resp.json();
      return { content: data.choices?.[0]?.message?.content || '' };
    }
  }

  // 主对话方法 — 支持 function calling 循环，兼容 OpenAI / Anthropic
  // 主对话方法 — 支持流式输出 + function calling 循环
    async chat(conversationMessages, onStream = null, executionContext = {}) {
      await this.loadConfig();
      if (!this.apiKey) {
        return { content: '请先在设置中配置 API Key。点击右上角齿轮图标进行设置。', toolResults: [] };
      }

      const contextMessages = await this.buildContext(conversationMessages, executionContext);
      const toolResults = [];
      let messages = [...contextMessages];
      let maxIterations = 30;

      const lastUserMsg = [...conversationMessages].reverse().find(m => m.role === 'user');
      const needsTools = this._mightNeedTools(lastUserMsg?.content || '');

      // 多轮工具调用时启动 Keep-Alive 防止 Service Worker 被杀
      let keepAliveStarted = false;
      // 单一释放点：所有 return / 异常路径都经过 try / finally，避免 KeepAlive 永不停。
      const stopKeepAliveIfStarted = () => {
        if (keepAliveStarted && globalThis.KeepAliveManager) {
          try { globalThis.KeepAliveManager.stop(); } catch { /* ignore */ }
          keepAliveStarted = false;
        }
      };

      try {
      let iteration = 0;
      while (maxIterations-- > 0) {
        iteration++;
        if (onStream) onStream({ type: 'thinking', iteration });

        // 第二轮开始启动保活（说明有工具调用循环）
        if (iteration > 1 && !keepAliveStarted && globalThis.KeepAliveManager) {
          globalThis.KeepAliveManager.start();
          keepAliveStarted = true;
        }

        // 进每轮 API 调用前折叠老 tool_result，避免上下文窗口被无脑堆满
        this._foldOlderToolResults(messages);

        let parsed;

        try {
          if (this.apiFormat === 'anthropic') {
            parsed = await this._callAnthropicStream(messages, needsTools || toolResults.length > 0, onStream, executionContext);
          } else {
            parsed = await this._callOpenAIStream(messages, needsTools || toolResults.length > 0, onStream, executionContext);
          }
        } catch (apiErr) {
          return { content: `⚠️ API 调用异常: ${apiErr?.message || apiErr}`, toolResults };
        }

        if (parsed.error) {
          return { content: parsed.error, toolResults };
        }

        const msg = parsed.message;
        messages.push(msg);

        // 没有工具调用 — 检查是否有 XML 格式的伪工具调用（某些模型的 fallback 行为）
        if (!msg.tool_calls || msg.tool_calls.length === 0) {
          const xmlToolCalls = this._parseXMLToolCalls(msg.content);
          if (xmlToolCalls.length > 0) {
            // 将 XML 伪工具调用转换为标准格式，继续执行
            msg.tool_calls = xmlToolCalls;
            // 标记当前轮次由 XML fallback 产生，供下游 _logAction 打 source 标记
            msg._xmlFallback = true;
            // 清除文本中的 XML 标签部分，保留纯文本说明
            msg.content = (msg.content || '').replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '').trim() || null;
          } else {
            // 验证：检测是否声称完成操作但没有工具调用
            const content = msg.content || '';
            const claimsAction = /已(发送|设置|创建|删除|添加|移动|保存|完成|执行|提醒|通知|朗读|清除|下载|截图|打开|关闭|切换|分组|静音)|成功|done|sent|created|saved/i.test(content);
            const lastUserMsgInner = [...conversationMessages].reverse().find(m => m.role === 'user');
            const userRequestedAction = /发送|通知|提醒|设置|创建|删除|添加|移动|保存|朗读|清除|下载|截图|打开|关闭|切换|分组|静音/i.test(lastUserMsgInner?.content || '');

            if (claimsAction && userRequestedAction && toolResults.length === 0) {
              // AI 声称完成了操作，但实际没有调用任何工具
              const warning = '\n\n⚠️ *注意：上述操作可能未实际执行。如果功能未生效，请重新尝试或检查扩展权限。*';
              this.extractKnowledge(content, conversationMessages);
              return { content: content + warning, toolResults };
            }

            this.extractKnowledge(content, conversationMessages);
            return { content, toolResults };
          }
        }

        // 执行工具调用
        for (const toolCall of msg.tool_calls) {
          const fnName = toolCall.function.name;
          const parsedArgs = this._parseToolArguments(toolCall.function.arguments);
          const toolSource = (msg._xmlFallback || (typeof toolCall.id === 'string' && toolCall.id.startsWith('xml_')))
            ? 'xml_fallback'
            : 'function_call';

          if (!parsedArgs.ok) {
            const args = { __rawArguments: parsedArgs.raw };
            const result = this._invalidToolArgumentsResult(fnName, parsedArgs.raw, parsedArgs.error);
            toolResults.push({ name: fnName, args, result });
            if (onStream) onStream({ type: 'tool_result', name: fnName, result });
            this._logAction(fnName, args, result, { source: toolSource });
            messages.push({
              role: 'tool',
              tool_call_id: toolCall.id,
              content: this._capToolResultContent(this._safeStringify(result), fnName)
            });
            continue;
          }

          const args = parsedArgs.args;
          toolCall.function.arguments = parsedArgs.normalizedArguments;
          const toolExecutionContext = this._createExecutionContext({
            ...executionContext,
            source: executionContext.source || 'AIEngine',
            surface: executionContext.surface || 'assistant-chat',
          }, args);

          const capabilityEvaluation = this._evaluateCapabilityAccess(fnName, toolExecutionContext);
          if (capabilityEvaluation.decision !== 'allow') {
            const deniedResult = capabilityEvaluation.result || this._fail(
              'CAPABILITY_PROFILE_TOOL_DENIED',
              `能力配置 ${capabilityEvaluation.profile?.name || 'unknown'} 不允许执行 ${fnName}`
            );
            toolResults.push({ name: fnName, args, result: deniedResult });
            if (onStream) onStream({ type: 'tool_result', name: fnName, result: deniedResult });
            messages.push({
              role: 'tool',
              tool_call_id: toolCall.id,
              content: this._capToolResultContent(JSON.stringify(deniedResult), fnName)
            });
            continue;
          }

          if (onStream) onStream({ type: 'tool_call', name: fnName, args });

          let result;
          try {
            if (fnName === 'saveSkill') {
              const id = await globalThis.MemoryDB.saveSkill({
                name: args.name, content: args.content,
                tags: args.tags || [], scope: args.scope || 'auto', source: 'user'
              });
              result = { success: true, message: `技能 "${args.name}" 已保存 (${args.scope || 'auto'} 模式)`, id };
            } else if (fnName === 'updateSkill') {
              const updated = await globalThis.MemoryDB.updateSkillContent(args.id, args.content);
              result = updated ? { success: true, message: `技能 "${updated.name}" 已更新` } : { success: false, message: '技能不存在' };
            } else if (fnName === 'listSkills') {
              const skills = await globalThis.MemoryDB.getAllSkills();
              result = { success: true, data: skills.map(s => ({ id: s.id, name: s.name, scope: s.scope, enabled: s.enabled, tags: s.tags, useCount: s.useCount, source: s.source })) };
            } else if (fnName === 'getSkillDetail') {
              const skill = await globalThis.MemoryDB.getSkill(args.id);
              result = skill ? { success: true, data: skill } : { success: false, message: '技能不存在' };
            } else if (fnName === 'toggleSkill') {
              const toggled = await globalThis.MemoryDB.toggleSkill(args.id, args.enabled);
              result = toggled ? { success: true, message: `技能 "${toggled.name}" 已${args.enabled ? '启用' : '禁用'}` } : { success: false, message: '技能不存在' };
            // ---- CDP 引擎 ----
            } else if (fnName === 'cdpClick') {
              result = await globalThis.CDPEngine.click(args.tabId, args);
            } else if (fnName === 'cdpType') {
              result = await globalThis.CDPEngine.type(args.tabId, args);
            } else if (fnName === 'cdpScroll') {
              result = await globalThis.CDPEngine.scroll(args.tabId, args);
            } else if (fnName === 'cdpHover') {
              result = await globalThis.CDPEngine.hover(args.tabId, args);
            } else if (fnName === 'cdpSelect') {
              result = await globalThis.CDPEngine.selectOption(args.tabId, args);
            } else if (fnName === 'cdpWaitForElement') {
              result = await globalThis.CDPEngine.waitForElement(args.tabId, args);
            } else if (fnName === 'cdpNavigate') {
              result = await globalThis.CDPEngine.navigate(args.tabId, args);
            } else if (fnName === 'cdpGoBack') {
              result = await globalThis.CDPEngine.goBack(args.tabId);
            } else if (fnName === 'cdpGoForward') {
              result = await globalThis.CDPEngine.goForward(args.tabId);
            } else if (fnName === 'cdpReload') {
              result = await globalThis.CDPEngine.reload(args.tabId);
            } else if (fnName === 'cdpElementScreenshot') {
              // legacy CDPEngine.elementScreenshot 只返回 base64。若调用方传 filename，
              // 走 downloadViaBlob（fetch→Blob→ObjectURL）落盘，避免 MV3 SW 里大 data URL 静默失败。
              const shotResult = await globalThis.CDPEngine.elementScreenshot(args.tabId, args);
              if (args.filename && shotResult && shotResult.success && typeof shotResult.data === 'string') {
                const saveAs = Boolean(args.saveAs);
                const safeName = /\.(png|jpg|jpeg)$/i.test(args.filename) ? args.filename : `${args.filename}.png`;
                const saveRes = await globalThis.downloadViaBlob({
                  base64: shotResult.data,
                  mimeType: 'image/png',
                  filename: safeName,
                  saveAs,
                });
                if (saveRes.success) {
                  result = {
                    success: true,
                    savedTo: saveRes.savedTo,
                    downloadId: saveRes.downloadId,
                    sizeBytes: saveRes.sizeBytes,
                    message: `✅ 元素截图已保存到：${saveRes.savedTo}${saveRes.sizeBytes ? `（${(saveRes.sizeBytes / 1024).toFixed(1)} KB）` : ''}${saveAs ? '（弹出了"另存为"对话框）' : ''}`,
                  };
                } else {
                  result = {
                    success: false,
                    data: shotResult.data,
                    message: `保存元素截图失败：${saveRes.message}。base64 已返回，但用户无法直接查看。`,
                  };
                }
              } else {
                result = shotResult;
              }
            } else if (fnName === 'checkLoginRequired') {
              result = await globalThis.CDPEngine.checkLoginRequired(args.tabId);
            // ---- Scraper ----
            } else if (fnName === 'extractTable') {
              result = await globalThis.ScraperModule.extractTable(args.tabId, args);
            } else if (fnName === 'extractList') {
              result = await globalThis.ScraperModule.extractList(args.tabId, args);
            } else if (fnName === 'extractLinks') {
              result = await globalThis.ScraperModule.extractLinks(args.tabId, args);
            } else if (fnName === 'extractStructured') {
              result = await globalThis.ScraperModule.extractStructured(args.tabId, args);
            } else if (fnName === 'exportJSON') {
              result = await globalThis.ScraperModule.exportJSON(args.data, args);
            } else if (fnName === 'exportCSV') {
              result = await globalThis.ScraperModule.exportCSV(args.data, args);
            // ---- 多智能体 ----
            } else if (fnName === 'planTask') {
              result = await globalThis.AgentSystem.plan(args.request, args.context);
            } else if (fnName === 'executeTask') {
              const taskQueue = this._getRuntimeModule('TaskQueue');
              result = await taskQueue.execute(args.taskId, args.steps, {
                executionContext: toolExecutionContext,
                capabilityProfile: toolExecutionContext.capabilityProfile,
              });
            } else if (fnName === 'cancelTask') {
              const taskQueue = this._getRuntimeModule('TaskQueue');
              await taskQueue.cancel(args.taskId);
              result = { success: true, message: `任务 ${args.taskId} 已取消` };
            } else if (fnName === 'getTaskStatus') {
              const taskQueue = this._getRuntimeModule('TaskQueue');
              result = taskQueue.getStatus(args.taskId) || { success: false, message: '任务不存在' };
            // ---- 工作流 ----
            } else if (fnName === 'saveWorkflow') {
              const workflowEngine = this._getRuntimeModule('WorkflowEngine');
              result = await workflowEngine.saveWorkflow(args);
            } else if (fnName === 'replayWorkflow') {
              const workflowEngine = this._getRuntimeModule('WorkflowEngine');
              result = await workflowEngine.replayWorkflow(args.workflowId, args.paramValues, { executionContext: toolExecutionContext });
            } else if (fnName === 'listWorkflows') {
              const workflowEngine = this._getRuntimeModule('WorkflowEngine');
              result = { success: true, data: await workflowEngine.listWorkflows() };
            } else if (fnName === 'deleteWorkflow') {
              const workflowEngine = this._getRuntimeModule('WorkflowEngine');
              result = await workflowEngine.deleteWorkflow(args.workflowId);
            } else if (fnName === 'scheduleWorkflow') {
              const workflowEngine = this._getRuntimeModule('WorkflowEngine');
              result = await workflowEngine.scheduleWorkflow(args.workflowId, { ...args, executionContext: toolExecutionContext });
            } else if (fnName === 'cancelSchedule') {
              const workflowEngine = this._getRuntimeModule('WorkflowEngine');
              result = await workflowEngine.cancelSchedule(args.workflowId);
            } else if (fnName === 'listSchedules') {
              const workflowEngine = this._getRuntimeModule('WorkflowEngine');
              result = { success: true, data: await workflowEngine.listSchedules() };
            } else if (fnName === 'listWorkflowRuns') {
              const workflowEngine = this._getRuntimeModule('WorkflowEngine');
              result = { success: true, data: await workflowEngine.listWorkflowRuns({ workflowId: args.workflowId || null, limit: args.limit, offset: args.offset }) };
            } else if (fnName === 'getWorkflowRunDetail') {
              const workflowEngine = this._getRuntimeModule('WorkflowEngine');
              result = { success: true, data: await workflowEngine.getWorkflowRunDetail(args.runRecordId) };
            // ---- 终端操作 ----
            } else if (fnName === 'executeLocalCommand') {
              result = await this._executeTerminalTool(fnName, args, toolExecutionContext);
            } else if (fnName === 'checkTerminalAvailable') {
              result = await this._executeTerminalTool(fnName, args, toolExecutionContext);
            } else if (fnName === 'sshConnect') {
              result = await this._executeTerminalTool(fnName, args, toolExecutionContext);
            } else if (fnName === 'sshExecute') {
              result = await this._executeTerminalTool(fnName, args, toolExecutionContext);
            } else if (fnName === 'sshDisconnect') {
              result = await this._executeTerminalTool(fnName, args, toolExecutionContext);
            } else if (fnName === 'listSSHSessions') {
              result = await this._executeTerminalTool(fnName, args, toolExecutionContext);
            } else if (globalThis.BrowserActions[fnName]) {
              result = await globalThis.BrowserActions[fnName](args);
            } else {
              result = this._fail('UNKNOWN_ACTION', `未知动作: ${fnName}`);
            }
            result = this._ensureResult(result, 'TOOL_EMPTY_RESULT', `工具 ${fnName} 未返回结果`);
          } catch (e) {
            const normalized = this._normalizeError(e, 'TOOL_EXECUTION_FAILED', '工具执行失败');
            result = this._fail(normalized.code, `执行失败: ${normalized.message}`, { details: normalized.details, retryable: normalized.retryable });
          }

          toolResults.push({ name: fnName, args, result });
          if (onStream) onStream({ type: 'tool_result', name: fnName, result });

          // 记录操作日志（XML 伪工具调用打 source 标记，便于后续审计）
          this._logAction(fnName, args, result, { source: toolSource });

          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: this._capToolResultContent(this._safeStringify(result), fnName)
          });
        }
      }

      if (keepAliveStarted && globalThis.KeepAliveManager) globalThis.KeepAliveManager.stop();
      return { content: '操作步骤过多，已停止执行。', toolResults };
      } finally {
        // 单一释放点：任何 return / 异常 / 提前退出都保证 KeepAlive 关闭。
        stopKeepAliveIfStarted();
      }
    }
    // Anthropic 流式调用
    // Anthropic 流式调用（带非流式回退）
      async _callAnthropicStream(messages, withTools, onStream, executionContext = {}) {
        const { system, messages: anthropicMsgs } = this.convertMessagesToAnthropic(messages);
        const body = { model: this.model, max_tokens: 4096, system, messages: anthropicMsgs };
        if (withTools) body.tools = this.convertToolsToAnthropic(this._getAvailableTools(executionContext));

        // 尝试流式，Service Worker 可能不支持 ReadableStream
        const useStream = onStream && typeof ReadableStream !== 'undefined';
        if (useStream) body.stream = true;

        const resp = await fetch(`${this.apiBase}/v1/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify(body)
        });

        if (!resp.ok) {
          const err = await resp.text();
          return { error: `API 请求失败: ${resp.status} — ${err}` };
        }

        // 非流式回退
        if (!useStream || !resp.body) {
          const data = await resp.json();
          return this.parseAnthropicResponse(data);
        }

        // 流式解析
        let textContent = '';
        const toolCalls = [];
        let currentToolIdx = -1;

        try {
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();

            for (const line of lines) {
              if (!line.startsWith('data: ')) continue;
              const data = line.slice(6).trim();
              if (data === '[DONE]') break;

              let event;
              try { event = JSON.parse(data); } catch { continue; }

              if (event.type === 'content_block_start') {
                const block = event.content_block;
                if (block.type === 'tool_use') {
                  currentToolIdx = toolCalls.length;
                  toolCalls.push({ id: block.id, name: block.name, inputJson: '' });
                }
              } else if (event.type === 'content_block_delta') {
                const delta = event.delta;
                if (delta.type === 'text_delta') {
                  textContent += delta.text;
                  if (onStream) onStream({ type: 'text_delta', text: delta.text });
                } else if (delta.type === 'input_json_delta' && currentToolIdx >= 0) {
                  toolCalls[currentToolIdx].inputJson += delta.partial_json;
                }
              } else if (event.type === 'content_block_stop') {
                currentToolIdx = -1;
              }
            }
          }
        } catch (e) {
          if (!textContent && toolCalls.length === 0) {
            return { error: `流式读取失败: ${e.message}` };
          }
        }

        const msgToolCalls = toolCalls.map(tc => ({
          id: tc.id, type: 'function',
          function: { name: tc.name, arguments: tc.inputJson }
        }));

        return {
          message: {
            role: 'assistant',
            content: textContent || null,
            tool_calls: msgToolCalls.length > 0 ? msgToolCalls : undefined
          }
        };
      }

    // OpenAI 流式调用
    // OpenAI 流式调用（带非流式回退）
      async _callOpenAIStream(messages, withTools, onStream, executionContext = {}) {
        const body = { model: this.model, messages };
        if (withTools) { body.tools = this._getAvailableTools(executionContext); body.tool_choice = 'auto'; }

        const useStream = onStream && typeof ReadableStream !== 'undefined';
        if (useStream) body.stream = true;

        const resp = await fetch(this._buildOpenAIUrl(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this.apiKey}` },
          body: JSON.stringify(body)
        });

        if (!resp.ok) {
          const err = await resp.text();
          return { error: `API 请求失败: ${resp.status} — ${err}` };
        }

        // 判断是否真的是流式响应:
        // 部分第三方代理即使请求了 stream=true 仍返回普通 JSON (content-type: application/json)。
        const contentType = resp.headers && resp.headers.get ? (resp.headers.get('content-type') || '') : '';
        const isActuallyStreaming = useStream && resp.body && !contentType.includes('application/json');

        if (!isActuallyStreaming) {
          const data = await resp.json();
          if (!data.choices || !data.choices[0]) {
            return { error: `API 返回格式异常: 缺少 choices 字段。响应: ${JSON.stringify(data).slice(0, 500)}` };
          }
          // 非流式也触发 onStream 让 UI 即时显示
          const content = data.choices[0].message && data.choices[0].message.content;
          if (content && onStream) {
            onStream({ type: 'text_delta', text: content });
          }
          return {
            message: data.choices[0].message,
            stop_reason: data.choices[0].finish_reason
          };
        }

        // 流式解析
        let textContent = '';
        const toolCallMap = {};

        try {
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();

            for (const line of lines) {
              if (!line.startsWith('data: ')) continue;
              const data = line.slice(6).trim();
              if (data === '[DONE]') break;

              let chunk;
              try { chunk = JSON.parse(data); } catch { continue; }

              const delta = chunk.choices?.[0]?.delta;
              if (!delta) continue;

              if (delta.content) {
                textContent += delta.content;
                if (onStream) onStream({ type: 'text_delta', text: delta.content });
              }

              if (delta.tool_calls) {
                for (const tc of delta.tool_calls) {
                  const idx = tc.index;
                  if (!toolCallMap[idx]) toolCallMap[idx] = { id: '', name: '', arguments: '' };
                  if (tc.id) toolCallMap[idx].id = tc.id;
                  if (tc.function?.name) toolCallMap[idx].name = tc.function.name;
                  if (tc.function?.arguments) toolCallMap[idx].arguments += tc.function.arguments;
                }
              }
            }
          }
        } catch (e) {
          if (!textContent && Object.keys(toolCallMap).length === 0) {
            return { error: `流式读取失败: ${e.message}` };
          }
        }

        const toolCalls = Object.values(toolCallMap).map(tc => ({
          id: tc.id, type: 'function',
          function: { name: tc.name, arguments: tc.arguments }
        }));

        return {
          message: {
            role: 'assistant',
            content: textContent || null,
            tool_calls: toolCalls.length > 0 ? toolCalls : undefined
          }
        };
      }
  // 判断用户输入是否可能需要工具调用
  _mightNeedTools(input) {
      // 始终启用工具 — 让模型自己决定是否使用工具
      // 之前的关键词匹配方式太脆弱，容易漏掉需要工具的场景，
      // 导致模型在文本中输出 XML 格式的伪工具调用而非真正执行
      return true;
    }
  /**
   * 解析模型在文本中输出的 XML 格式伪工具调用
   * 某些模型（特别是国产模型或兼容 API）不走标准 function calling，
   * 而是在回复文本中输出类似:
   *   <tool_call>
   *   <tool name="openTab">
   *   <parameter name="url">https://example.com</parameter>
   *   </tool>
   *   </tool_call>
   * 此方法将其解析为标准 tool_calls 格式
   */
  _parseXMLToolCalls(text) {
    if (!text) return [];
    const toolCalls = [];
    const toolCallRegex = /<tool_call>([\s\S]*?)<\/tool_call>/g;
    let match;
    while ((match = toolCallRegex.exec(text)) !== null) {
      const block = match[1];
      const toolMatch = block.match(/<tool\s+name="([^"]+)">([\s\S]*?)<\/tool>/);
      if (!toolMatch) continue;
      const fnName = toolMatch[1];
      const paramsBlock = toolMatch[2];
      const args = {};
      const paramRegex = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/parameter>/g;
      let pm;
      while ((pm = paramRegex.exec(paramsBlock)) !== null) {
        const val = pm[2].trim();
        // 尝试解析为 JSON 值（数字、布尔、对象、数组）
        try {
          args[pm[1]] = JSON.parse(val);
        } catch {
          args[pm[1]] = val;
        }
      }
      // 映射常见的非标准工具名到实际工具名
      const nameMap = { 'tabs_create': 'openTab', 'tabs_close': 'closeTabs', 'tabs_list': 'listTabs' };
      const resolvedName = nameMap[fnName] || fnName;
      toolCalls.push({
        id: `xml_${Date.now()}_${toolCalls.length}`,
        type: 'function',
        function: { name: resolvedName, arguments: JSON.stringify(args) }
      });
    }
    return toolCalls;
  }


  // 从对话中自动提取值得记住的知识，并尝试提炼技能
  async extractKnowledge(aiResponse, conversationMessages) {
    if (!aiResponse || conversationMessages.length < 2) return;

    try {
      const lastUserMsg = [...conversationMessages].reverse().find(m => m.role === 'user');
      if (!lastUserMsg) return;

      const systemPrompt = `分析这段对话，提取两类信息并返回 JSON:

1. knowledge: 值得长期记住的知识点
2. skill: 如果对话中包含可复用的流程、规则或模式，提炼为一个技能（Markdown 文档）

返回格式:
{
  "knowledge": [{"category": "preference|pattern|fact", "key": "简短标识", "value": "具体内容", "importance": 1-10}],
  "skill": null 或 {"name": "技能名", "content": "Markdown 内容", "tags": ["关键词"], "scope": "auto"}
}

技能提炼标准:
- 用户明确说"记住"、"以后..."、"每次..."等表达时，一定要创建技能
- 用户描述了一个多步骤流程时，提炼为技能
- 用户纠正了 AI 的行为时，提炼为行为规则技能
- 普通的一次性请求不需要创建技能

只返回 JSON，不要其他内容。`;

      const result = await this.callAPI(systemPrompt, [
        { role: 'user', content: `用户说: ${lastUserMsg.content}\nAI 回复: ${aiResponse}` }
      ], 500);

      const text = result.content || '{}';
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);

        if (parsed.knowledge && Array.isArray(parsed.knowledge)) {
          for (const item of parsed.knowledge) {
            if (item.key && item.value) {
              await globalThis.MemoryDB.saveKnowledge(item.category, item.key, item.value, item.importance || 5);
            }
          }
        }

        if (parsed.skill && parsed.skill.name && parsed.skill.content) {
          await globalThis.MemoryDB.saveSkill({
            name: parsed.skill.name,
            content: parsed.skill.content,
            tags: parsed.skill.tags || [],
            scope: parsed.skill.scope || 'auto',
            source: 'learned'
          });
        }
      }
    } catch {
      // 知识/技能提取失败不影响主流程
    }
  }

  // 记录操作日志
  async _logAction(toolName, args, result, meta = {}) {
    try {
      const log = {
        id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        timestamp: Date.now(),
        tool: toolName,
        args: this._sanitizeArgs(args),
        success: result?.success !== false,
        code: result?.error?.code || null,
        message: result?.message || result?.error?.message || (result?.success === false ? '执行失败' : '执行成功'),
        source: typeof meta?.source === 'string' && meta.source ? meta.source : 'function_call',
      };
      
      // 使用 chrome.storage.local 存储日志（最多保留 200 条）
      const data = await chrome.storage.local.get('action_logs');
      const logs = data.action_logs || [];
      logs.unshift(log);
      if (logs.length > 200) logs.length = 200;
      await chrome.storage.local.set({ action_logs: logs });
    } catch (e) {
      if (this.log?.warn) this.log.warn('记录操作日志失败', e);
      // 日志记录失败不影响主流程
    }
  }

  // 清理敏感参数（如 API Key）
  _sanitizeArgs(args) {
    if (!args) return {};
    const sanitized = { ...args };
    const sensitiveKeys = ['apiKey', 'password', 'token', 'secret'];
    for (const key of sensitiveKeys) {
      if (sanitized[key]) sanitized[key] = '***';
    }
    return sanitized;
  }
}

// ---- V2 新增工具定义 ----
const V2_TOOL_DEFINITIONS = [
  // CDP 引擎
  { type: 'function', function: { name: 'cdpClick', description: '通过 CDP 点击页面元素', parameters: { type: 'object', properties: { tabId: { type: 'number', description: '标签页 ID' }, selector: { type: 'string', description: 'CSS 选择器' }, x: { type: 'number', description: '可选 X 坐标' }, y: { type: 'number', description: '可选 Y 坐标' } }, required: ['tabId'] } } },
  { type: 'function', function: { name: 'cdpType', description: '通过 CDP 在输入框中输入文本', parameters: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string', description: 'CSS 选择器' }, text: { type: 'string', description: '要输入的文本' }, clearFirst: { type: 'boolean', description: '是否先清空' } }, required: ['tabId', 'selector', 'text'] } } },
  { type: 'function', function: { name: 'cdpScroll', description: '通过 CDP 滚动页面', parameters: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string' }, direction: { type: 'string', enum: ['up', 'down'] }, amount: { type: 'number' }, toTop: { type: 'boolean' }, toBottom: { type: 'boolean' } }, required: ['tabId'] } } },
  { type: 'function', function: { name: 'cdpHover', description: '通过 CDP 悬停在元素上', parameters: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string' } }, required: ['tabId', 'selector'] } } },
  { type: 'function', function: { name: 'cdpSelect', description: '通过 CDP 选择下拉框选项', parameters: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string' }, value: { type: 'string' } }, required: ['tabId', 'selector', 'value'] } } },
  { type: 'function', function: { name: 'cdpWaitForElement', description: '等待页面元素出现', parameters: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string' }, timeout: { type: 'number', description: '超时毫秒数，默认 10000' } }, required: ['tabId', 'selector'] } } },
  { type: 'function', function: { name: 'cdpNavigate', description: '通过 CDP 导航到指定 URL', parameters: { type: 'object', properties: { tabId: { type: 'number' }, url: { type: 'string' } }, required: ['tabId', 'url'] } } },
  { type: 'function', function: { name: 'cdpGoBack', description: '通过 CDP 后退到上一页', parameters: { type: 'object', properties: { tabId: { type: 'number' } }, required: ['tabId'] } } },
  { type: 'function', function: { name: 'cdpGoForward', description: '通过 CDP 前进到下一页', parameters: { type: 'object', properties: { tabId: { type: 'number' } }, required: ['tabId'] } } },
  { type: 'function', function: { name: 'cdpReload', description: '通过 CDP 刷新页面', parameters: { type: 'object', properties: { tabId: { type: 'number' } }, required: ['tabId'] } } },
  { type: 'function', function: { name: 'cdpElementScreenshot', description: '通过 CDP 截取指定元素的截图。若传 filename，截图会保存到浏览器下载目录；否则仅返回 base64（对话里不可见）。', parameters: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string' }, filename: { type: 'string', description: '可选，保存文件名（相对 Downloads 目录）；不传则仅返回 base64' }, saveAs: { type: 'boolean', description: '可选，true 弹出"另存为"对话框' } }, required: ['tabId', 'selector'] } } },
  { type: 'function', function: { name: 'checkLoginRequired', description: '检测当前页面是否需要用户登录。当页面操作失败或内容异常时调用此工具判断是否因为未登录', parameters: { type: 'object', properties: { tabId: { type: 'number' } }, required: ['tabId'] } } },
  // Scraper
  { type: 'function', function: { name: 'extractTable', description: '从页面提取表格数据为对象数组', parameters: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string', description: '表格 CSS 选择器' } }, required: ['tabId', 'selector'] } } },
  { type: 'function', function: { name: 'extractList', description: '从页面提取列表项为字符串数组', parameters: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string', description: '列表 CSS 选择器' } }, required: ['tabId', 'selector'] } } },
  { type: 'function', function: { name: 'extractLinks', description: '从已渲染 DOM 中提取链接，适用于 SPA/动态渲染页面；会等待链接出现并返回绝对 URL', parameters: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string', description: 'CSS 选择器；可以是 a[href] 或包含链接的容器，默认 a[href]' }, keyword: { type: 'string', description: '在文本、href、title、aria-label 中过滤关键词' }, textIncludes: { type: 'string', description: '按链接文本过滤' }, hrefIncludes: { type: 'string', description: '按链接 URL 过滤' }, limit: { type: 'number', description: '最多返回条数，默认 100，最大 500' }, timeout: { type: 'number', description: '等待动态链接出现的超时毫秒数，默认 5000，最大 30000' } }, required: ['tabId'] } } },
  { type: 'function', function: { name: 'extractStructured', description: '按 schema 从页面提取结构化数据', parameters: { type: 'object', properties: { tabId: { type: 'number' }, schema: { type: 'object', description: '提取 schema: { fields: [{ name, selector, attribute? }] }' } }, required: ['tabId', 'schema'] } } },
  { type: 'function', function: { name: 'exportJSON', description: '将数据导出为 JSON 文件下载', parameters: { type: 'object', properties: { data: { description: '要导出的数据' }, filename: { type: 'string' } }, required: ['data', 'filename'] } } },
  { type: 'function', function: { name: 'exportCSV', description: '将数据导出为 CSV 文件下载', parameters: { type: 'object', properties: { data: { type: 'array', items: { type: 'object' }, description: '对象数组' }, filename: { type: 'string' } }, required: ['data', 'filename'] } } },
  // 增强 Chrome API
  { type: 'function', function: { name: 'getCookies', description: '获取指定域名的 Cookie', parameters: { type: 'object', properties: { domain: { type: 'string' } }, required: ['domain'] } } },
  { type: 'function', function: { name: 'setCookie', description: '设置 Cookie', parameters: { type: 'object', properties: { domain: { type: 'string' }, name: { type: 'string' }, value: { type: 'string' }, path: { type: 'string' }, secure: { type: 'boolean' }, httpOnly: { type: 'boolean' }, expirationDate: { type: 'number' } }, required: ['domain', 'name', 'value'] } } },
  { type: 'function', function: { name: 'deleteCookie', description: '删除指定 Cookie', parameters: { type: 'object', properties: { domain: { type: 'string' }, name: { type: 'string' } }, required: ['domain', 'name'] } } },
  { type: 'function', function: { name: 'speak', description: '使用文字转语音朗读文本', parameters: { type: 'object', properties: { text: { type: 'string' }, lang: { type: 'string', description: '语言代码，如 zh-CN' }, rate: { type: 'number', description: '语速，0.1-10' } }, required: ['text'] } } },
  { type: 'function', function: { name: 'stopSpeaking', description: '停止语音朗读', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'clearBrowsingData', description: '清除浏览数据', parameters: { type: 'object', properties: { dataTypes: { type: 'array', items: { type: 'string' }, description: '数据类型: cache, cookies, history 等' }, since: { type: 'number', description: '起始时间戳' } }, required: ['dataTypes'] } } },
  { type: 'function', function: { name: 'addToReadingList', description: '添加到阅读列表', parameters: { type: 'object', properties: { title: { type: 'string' }, url: { type: 'string' } }, required: ['title', 'url'] } } },
  { type: 'function', function: { name: 'removeFromReadingList', description: '从阅读列表移除', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
  { type: 'function', function: { name: 'getReadingList', description: '获取阅读列表', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'listExtensions', description: '列出已安装的扩展程序', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'toggleExtension', description: '启用或禁用扩展程序', parameters: { type: 'object', properties: { id: { type: 'string' }, enabled: { type: 'boolean' } }, required: ['id', 'enabled'] } } },
  { type: 'function', function: { name: 'getTopSites', description: '获取最常访问的网站列表', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'muteTab', description: '静音标签页', parameters: { type: 'object', properties: { tabId: { type: 'number' } }, required: ['tabId'] } } },
  { type: 'function', function: { name: 'unmuteTab', description: '取消静音标签页', parameters: { type: 'object', properties: { tabId: { type: 'number' } }, required: ['tabId'] } } },
  { type: 'function', function: { name: 'updateTabGroup', description: '更新标签页分组属性', parameters: { type: 'object', properties: { groupId: { type: 'number' }, title: { type: 'string' }, color: { type: 'string' }, collapsed: { type: 'boolean' } }, required: ['groupId'] } } },
  // 多智能体
  { type: 'function', function: { name: 'planTask', description: '将复杂请求分解为多步骤任务计划', parameters: { type: 'object', properties: { request: { type: 'string', description: '用户请求' }, context: { type: 'object', description: '可选上下文' } }, required: ['request'] } } },
  { type: 'function', function: { name: 'executeTask', description: '执行多步骤任务计划', parameters: { type: 'object', properties: { taskId: { type: 'string' }, steps: { type: 'array', items: { type: 'object' }, description: '任务步骤列表' } }, required: ['taskId', 'steps'] } } },
  { type: 'function', function: { name: 'cancelTask', description: '取消正在执行的任务', parameters: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] } } },
  { type: 'function', function: { name: 'getTaskStatus', description: '获取任务执行状态', parameters: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] } } },
  // 工作流
  { type: 'function', function: { name: 'saveWorkflow', description: '保存当前操作为可重放的工作流模板', parameters: { type: 'object', properties: { name: { type: 'string' }, steps: { type: 'array', items: { type: 'object' } }, parameters: { type: 'array', items: { type: 'string' } } }, required: ['name', 'steps'] } } },
  { type: 'function', function: { name: 'replayWorkflow', description: '重放已保存的工作流', parameters: { type: 'object', properties: { workflowId: { type: 'string' }, paramValues: { type: 'object', description: '参数值映射' } }, required: ['workflowId'] } } },
  { type: 'function', function: { name: 'listWorkflows', description: '列出所有已保存的工作流', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'deleteWorkflow', description: '删除工作流', parameters: { type: 'object', properties: { workflowId: { type: 'string' } }, required: ['workflowId'] } } },
  { type: 'function', function: { name: 'scheduleWorkflow', description: '设置工作流定时执行', parameters: { type: 'object', properties: { workflowId: { type: 'string' }, delayMinutes: { type: 'number' }, repeatMinutes: { type: 'number' } }, required: ['workflowId'] } } },
  { type: 'function', function: { name: 'cancelSchedule', description: '取消工作流定时调度', parameters: { type: 'object', properties: { workflowId: { type: 'string' } }, required: ['workflowId'] } } },
  { type: 'function', function: { name: 'listSchedules', description: '列出所有活跃的工作流调度', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'listWorkflowRuns', description: '列出工作流运行历史', parameters: { type: 'object', properties: { workflowId: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } } } } },
  { type: 'function', function: { name: 'getWorkflowRunDetail', description: '获取工作流运行详情', parameters: { type: 'object', properties: { runRecordId: { type: 'string' } }, required: ['runRecordId'] } } },
  // 终端操作（需要安装 Native Host）
  { type: 'function', function: { name: 'executeLocalCommand', description: '在本地终端执行命令。需要先获得用户明确确认，并传入 approved=true。危险命令会被阻止。', parameters: { type: 'object', properties: { command: { type: 'string', description: '要执行的命令，如 ls、npm test、git status' }, cwd: { type: 'string', description: '工作目录（可选）' }, timeout: { type: 'number', description: '超时毫秒数，默认 30000' }, approved: { type: 'boolean', description: '仅在用户已明确确认执行该高权限操作后传 true' } }, required: ['command'] } } },
  { type: 'function', function: { name: 'checkTerminalAvailable', description: '检查本地终端功能是否可用（是否已安装 Native Host）', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'sshConnect', description: '连接 SSH 服务器。支持密码或密钥认证。需要先获得用户明确确认，并传入 approved=true。', parameters: { type: 'object', properties: { host: { type: 'string', description: '服务器地址' }, port: { type: 'number', description: '端口，默认 22' }, username: { type: 'string', description: '用户名' }, password: { type: 'string', description: '密码（与 privateKeyPath 二选一）' }, privateKeyPath: { type: 'string', description: '私钥文件路径（与 password 二选一）' }, approved: { type: 'boolean', description: '仅在用户已明确确认建立 SSH 连接后传 true' } }, required: ['host', 'username'] } } },
  { type: 'function', function: { name: 'sshExecute', description: '在已连接的 SSH 服务器上执行命令。需要先获得用户明确确认，并传入 approved=true。', parameters: { type: 'object', properties: { sessionId: { type: 'string', description: 'SSH 会话 ID' }, command: { type: 'string', description: '要执行的命令' }, approved: { type: 'boolean', description: '仅在用户已明确确认执行该高权限操作后传 true' } }, required: ['sessionId', 'command'] } } },
  { type: 'function', function: { name: 'sshDisconnect', description: '断开 SSH 连接', parameters: { type: 'object', properties: { sessionId: { type: 'string', description: 'SSH 会话 ID' } }, required: ['sessionId'] } } },
  { type: 'function', function: { name: 'listSSHSessions', description: '列出所有活跃的 SSH 会话', parameters: { type: 'object', properties: {} } } }
];

// 将 V2 工具定义追加到全局 TOOL_DEFINITIONS
if (typeof globalThis !== 'undefined' && globalThis.TOOL_DEFINITIONS) {
  globalThis.TOOL_DEFINITIONS.push(...V2_TOOL_DEFINITIONS);
}

if (typeof globalThis !== 'undefined') {
  globalThis.AIEngine = AIEngine;
  globalThis.buildSystemPrompt = buildSystemPrompt;
}
