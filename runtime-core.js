const RuntimeCore = (() => {
  const moduleRegistry = new Map();

  function normalizeError(error, fallbackCode = 'UNKNOWN_ERROR', fallbackMessage = '未知错误') {
    if (!error) {
      return { code: fallbackCode, message: fallbackMessage };
    }

    if (typeof error === 'string') {
      return { code: fallbackCode, message: error };
    }

    if (typeof error === 'object') {
      return {
        code: error.code || fallbackCode,
        message: error.message || fallbackMessage,
        details: error.details,
        retryable: error.retryable === true,
      };
    }

    return { code: fallbackCode, message: fallbackMessage };
  }

  function ok(data, extra = {}) {
    return {
      success: true,
      data,
      ...extra,
    };
  }

  function fail(code, message, extra = {}) {
    return {
      success: false,
      error: {
        code,
        message,
        details: extra.details,
        retryable: extra.retryable === true,
      },
      message,
      ...extra,
    };
  }

  function ensureResult(result, fallbackCode = 'UNKNOWN_RESULT', fallbackMessage = '操作未返回结果') {
    if (result && typeof result === 'object' && typeof result.success === 'boolean') {
      if (!result.success && !result.error) {
        return {
          ...result,
          error: {
            code: fallbackCode,
            message: result.message || fallbackMessage,
          }
        };
      }
      return result;
    }

    if (result === undefined) {
      return fail(fallbackCode, fallbackMessage);
    }

    return ok(result);
  }

  const SECURITY_DECISIONS = {
    ALLOW: 'allow',
    REQUIRE_APPROVAL: 'require_approval',
    DENY: 'deny',
  };

  const SECURITY_RISK_LEVELS = {
    LOW: 'low',
    MEDIUM: 'medium',
    HIGH: 'high',
    CRITICAL: 'critical',
  };

  const DEFAULT_SECURITY_CONFIG = {
    approvalMode: 'manual',
    allowLegacyApprovedBoolean: false,
    approvalTtlMs: 5 * 60 * 1000,
    redactSecrets: true,
    // SSRF 保护：默认允许私有网络（浏览器扩展天然在用户主机上有访问本地网络的合理场景）。
    // scheduled / background capabilityProfile 下会自动强制为 false，无需用户配置。
    allowPrivateNetworks: true,
    // 域名策略：allowlist 非空时只允许匹配项；blocklist 始终生效。
    // 匹配语法：字符串等值或以 '.' 开头的后缀匹配（例如 '.example.com' 匹配 a.example.com）。
    domainAllowlist: [],
    domainBlocklist: [],
    // 提示注入扫描：默认开启，仅记录/标记，不阻断；调用方决定是否拦截。
    scanPromptContent: true,
  };

  const DEFAULT_CAPABILITY_PROFILES = {
    interactive: {
      name: 'interactive',
      allowedTools: '*',
      blockedTools: [],
      memoryLayers: ['profile', 'project', 'session'],
      injectSessionMemory: true,
      isolated: false,
    },
    workflow: {
      name: 'workflow',
      allowedTools: '*',
      blockedTools: [],
      memoryLayers: ['profile', 'project', 'session'],
      injectSessionMemory: true,
      isolated: true,
    },
    scheduled: {
      name: 'scheduled',
      allowedTools: '*',
      blockedTools: ['executeLocalCommand', 'sshConnect', 'sshExecute', 'sshDisconnect', 'listSSHSessions', 'clearBrowsingData', 'toggleExtension', 'executeScript', 'injectScript', 'injectCSS'],
      memoryLayers: ['profile', 'project'],
      injectSessionMemory: false,
      isolated: true,
    },
    background: {
      name: 'background',
      allowedTools: '*',
      blockedTools: ['executeLocalCommand', 'sshConnect', 'sshExecute', 'sshDisconnect', 'listSSHSessions', 'executeScript', 'injectScript', 'injectCSS'],
      memoryLayers: ['profile', 'project'],
      injectSessionMemory: false,
      isolated: true,
    },
    readonly: {
      name: 'readonly',
      allowedTools: ['listTabs', 'searchHistory', 'getBookmarks', 'searchBookmarks', 'getPageContent', 'captureScreenshot', 'extractTable', 'extractList', 'extractStructured', 'listWorkflows', 'listSchedules', 'listWorkflowRuns', 'getWorkflowRunDetail', 'getTaskStatus', 'checkTerminalAvailable', 'listSSHSessions', 'getReadingList', 'getTopSites', 'checkLoginRequired'],
      blockedTools: [],
      memoryLayers: ['profile', 'project'],
      injectSessionMemory: false,
      isolated: false,
    },
  };

  const PRIVILEGED_TERMINAL_TOOL_NAMES = ['executeLocalCommand', 'sshConnect', 'sshExecute'];

  const TOOL_SECURITY_RULES = {
    executeLocalCommand: {
      privileged: true,
      risk: SECURITY_RISK_LEVELS.HIGH,
      requiresApproval: true,
      reasons: ['privileged_terminal_tool'],
    },
    sshConnect: {
      privileged: true,
      risk: SECURITY_RISK_LEVELS.HIGH,
      requiresApproval: true,
      reasons: ['privileged_terminal_tool'],
    },
    sshExecute: {
      privileged: true,
      risk: SECURITY_RISK_LEVELS.HIGH,
      requiresApproval: true,
      reasons: ['privileged_terminal_tool'],
    },
    checkTerminalAvailable: {
      privileged: false,
      risk: SECURITY_RISK_LEVELS.LOW,
      requiresApproval: false,
      reasons: [],
    },
  };

  let securityConfig = { ...DEFAULT_SECURITY_CONFIG };

  function normalizeApproval(approval = {}, fallback = {}) {
    if (approval === true) {
      return {
        id: null,
        granted: true,
        scope: 'once',
        approvedAt: null,
        source: fallback.source || null,
        legacyBoolean: false,
      };
    }

    if (!approval || typeof approval !== 'object') {
      return {
        id: null,
        granted: false,
        scope: 'once',
        approvedAt: null,
        source: fallback.source || null,
        legacyBoolean: false,
      };
    }

    return {
      id: typeof approval.id === 'string' && approval.id ? approval.id : (fallback.id || null),
      granted: approval.granted === true || fallback.granted === true,
      scope: typeof approval.scope === 'string' && approval.scope ? approval.scope : 'once',
      approvedAt: Number.isFinite(approval.approvedAt) ? approval.approvedAt : (fallback.approvedAt || null),
      source: typeof approval.source === 'string' && approval.source ? approval.source : (fallback.source || null),
      legacyBoolean: approval.legacyBoolean === true || fallback.legacyBoolean === true,
    };
  }

  function cloneCapabilityProfile(profile = {}) {
    return {
      ...profile,
      allowedTools: Array.isArray(profile.allowedTools) ? [...profile.allowedTools] : profile.allowedTools,
      blockedTools: Array.isArray(profile.blockedTools) ? [...profile.blockedTools] : [],
      memoryLayers: Array.isArray(profile.memoryLayers) ? [...profile.memoryLayers] : ['profile'],
    };
  }

  function deriveCapabilityProfileName(input = {}) {
    if (typeof input === 'string' && input) {
      return input;
    }

    if (!input || typeof input !== 'object') {
      return 'interactive';
    }

    if (typeof input.capabilityProfile === 'string' && input.capabilityProfile) {
      return input.capabilityProfile;
    }

    if (input.surface === 'readonly') {
      return 'readonly';
    }

    if (input.userInitiated === false && (input.scheduleId || input.surface === 'workflow-alarm' || /alarm|schedule/i.test(String(input.source || '')))) {
      return 'scheduled';
    }

    if (input.surface === 'background' || /^background/i.test(String(input.source || ''))) {
      return 'background';
    }

    if (input.workflowId || input.taskId || input.surface === 'workflow' || input.surface === 'task-queue') {
      return input.userInitiated === false ? 'scheduled' : 'workflow';
    }

    return 'interactive';
  }

  function resolveCapabilityProfile(input = {}) {
    const profileName = deriveCapabilityProfileName(input);
    const base = cloneCapabilityProfile(DEFAULT_CAPABILITY_PROFILES[profileName] || DEFAULT_CAPABILITY_PROFILES.interactive);

    if (input && typeof input === 'object' && !Array.isArray(input)) {
      if (input.allowedTools === '*') {
        base.allowedTools = '*';
      } else if (Array.isArray(input.allowedTools)) {
        base.allowedTools = [...input.allowedTools];
      }

      if (Array.isArray(input.blockedTools)) {
        base.blockedTools = [...new Set([...(base.blockedTools || []), ...input.blockedTools])];
      }

      if (Array.isArray(input.memoryLayers) && input.memoryLayers.length > 0) {
        base.memoryLayers = [...input.memoryLayers];
      }

      if (typeof input.injectSessionMemory === 'boolean') {
        base.injectSessionMemory = input.injectSessionMemory;
      }

      if (typeof input.isolated === 'boolean') {
        base.isolated = input.isolated;
      }

      if (typeof input.name === 'string' && input.name) {
        base.name = input.name;
      }
    }

    return base;
  }

  function normalizeMemoryScope(scope = {}, context = {}) {
    const input = scope && typeof scope === 'object' ? scope : {};
    const source = context && typeof context === 'object' ? context : {};
    return {
      layer: typeof input.layer === 'string' && input.layer ? input.layer : 'profile',
      projectId: input.projectId ?? source.projectId ?? null,
      sessionId: input.sessionId ?? source.sessionId ?? null,
      conversationId: input.conversationId ?? source.conversationId ?? null,
    };
  }

  function isToolAllowedByCapabilityProfile(toolName, profileInput = {}) {
    const profile = resolveCapabilityProfile(profileInput);

    if (Array.isArray(profile.blockedTools) && profile.blockedTools.includes(toolName)) {
      return false;
    }

    if (profile.allowedTools === '*') {
      return true;
    }

    if (Array.isArray(profile.allowedTools)) {
      return profile.allowedTools.includes(toolName);
    }

    return true;
  }

  function createExecutionContext(input = {}) {
    const context = input && typeof input === 'object' ? input : {};
    const extractedApproval = extractApprovalFromArgs(context.args);
    const baseApproval = normalizeApproval(context.approval, extractedApproval);
    const capabilityProfile = resolveCapabilityProfile(context);

    if (!baseApproval.id && extractedApproval.id) {
      baseApproval.id = extractedApproval.id;
    }
    if (!baseApproval.granted && extractedApproval.granted) {
      baseApproval.granted = true;
    }
    if (!baseApproval.approvedAt && extractedApproval.approvedAt) {
      baseApproval.approvedAt = extractedApproval.approvedAt;
    }
    if (!baseApproval.source && extractedApproval.source) {
      baseApproval.source = extractedApproval.source;
    }
    if (!baseApproval.legacyBoolean && extractedApproval.legacyBoolean) {
      baseApproval.legacyBoolean = true;
    }
    const memoryScope = normalizeMemoryScope(context.memoryScope, context);
    if (capabilityProfile.injectSessionMemory === false) {
      memoryScope.sessionId = null;
      memoryScope.conversationId = null;
    }

    return {
      surface: typeof context.surface === 'string' && context.surface ? context.surface : 'unknown',
      source: typeof context.source === 'string' && context.source ? context.source : 'unknown',
      mode: typeof context.mode === 'string' && context.mode ? context.mode : (context.userInitiated === false ? 'background' : 'interactive'),
      sessionId: context.sessionId ?? null,
      conversationId: context.conversationId ?? null,
      requestId: context.requestId ?? null,
      taskId: context.taskId ?? null,
      workflowId: context.workflowId ?? null,
      scheduleId: context.scheduleId ?? null,
      runId: context.runId ?? null,
      snapshotId: context.snapshotId ?? null,
      rollbackId: context.rollbackId ?? null,
      userInitiated: context.userInitiated === true,
      createdAt: Number.isFinite(context.createdAt) ? context.createdAt : Date.now(),
      capabilityProfile: capabilityProfile.name,
      memoryScope,
      isolated: context.isolated === true || capabilityProfile.isolated === true,
      metadata: context.metadata && typeof context.metadata === 'object' ? { ...context.metadata } : {},
      approval: baseApproval,
    };
  }

  function normalizeExecutionContext(context = {}) {
    if (!context || typeof context !== 'object') {
      return createExecutionContext();
    }

    const normalized = createExecutionContext(context);

    if (context.approved === true && !normalized.approval.granted) {
      normalized.approval.granted = true;
      normalized.approval.legacyBoolean = true;
    }

    if (typeof context.approvalId === 'string' && context.approvalId && !normalized.approval.id) {
      normalized.approval.id = context.approvalId;
    }

    if ((!normalized.capabilityProfile || normalized.capabilityProfile === 'interactive') && context.capabilityProfile) {
      normalized.capabilityProfile = resolveCapabilityProfile(context.capabilityProfile).name;
    }

    if ((!normalized.memoryScope || typeof normalized.memoryScope !== 'object') && context.memoryScope) {
      normalized.memoryScope = normalizeMemoryScope(context.memoryScope, context);
    }

    return normalized;
  }

  function extractApprovalFromArgs(args = {}) {
    if (!args || typeof args !== 'object') {
      return {
        id: null,
        granted: false,
        scope: 'once',
        approvedAt: null,
        source: null,
        legacyBoolean: false,
      };
    }

    const nestedApproval = args.approval && typeof args.approval === 'object' ? args.approval : null;

    return {
      id: typeof args.approvalId === 'string' && args.approvalId ? args.approvalId : (nestedApproval?.id || null),
      granted: args.approved === true || nestedApproval?.granted === true,
      scope: typeof nestedApproval?.scope === 'string' && nestedApproval.scope ? nestedApproval.scope : 'once',
      approvedAt: Number.isFinite(nestedApproval?.approvedAt) ? nestedApproval.approvedAt : null,
      source: typeof nestedApproval?.source === 'string' && nestedApproval.source ? nestedApproval.source : null,
      legacyBoolean: args.approved === true,
    };
  }

  function getToolSecurityRule(toolName) {
    const rule = TOOL_SECURITY_RULES[toolName];
    return {
      privileged: rule?.privileged === true,
      risk: rule?.risk || SECURITY_RISK_LEVELS.LOW,
      requiresApproval: rule?.requiresApproval === true,
      reasons: Array.isArray(rule?.reasons) ? [...rule.reasons] : [],
    };
  }

  function buildSecurityMeta(input = {}) {
    return {
      decision: input.decision || SECURITY_DECISIONS.ALLOW,
      risk: input.risk || SECURITY_RISK_LEVELS.LOW,
      reasons: Array.isArray(input.reasons) ? input.reasons : [],
      approvalRequest: input.approvalRequest || null,
    };
  }

  function buildApprovalPreview(toolName, args = {}) {
    if (toolName === 'executeLocalCommand') {
      return {
        command: args.command,
        cwd: args.cwd || null,
      };
    }

    if (toolName === 'sshConnect') {
      return {
        host: args.host,
        port: args.port || 22,
        username: args.username,
      };
    }

    if (toolName === 'sshExecute') {
      return {
        sessionId: args.sessionId,
        command: args.command,
      };
    }

    return null;
  }

  function buildApprovalRequiredResult(toolName, args, context, options = {}) {
    const message = options.message || '高权限操作需要显式确认。请确认后重试。';
    const code = options.code || 'PRIVILEGED_TOOL_APPROVAL_REQUIRED';
    return fail(code, message, {
      requiresApproval: true,
      tool: toolName,
      security: buildSecurityMeta({
        decision: SECURITY_DECISIONS.REQUIRE_APPROVAL,
        risk: options.risk || getToolSecurityRule(toolName).risk,
        reasons: options.reasons || getToolSecurityRule(toolName).reasons,
        approvalRequest: {
          tool: toolName,
          preview: buildApprovalPreview(toolName, args),
          scopeOptions: ['once', 'session'],
          context: {
            surface: context.surface,
            source: context.source,
          },
        },
      }),
      ...(options.extra || {}),
    });
  }

  function buildDeniedResult(toolName, message, context, options = {}) {
    const code = options.code || 'SECURITY_POLICY_DENIED';
    return fail(code, message || '安全策略已拒绝本次操作', {
      tool: toolName,
      security: buildSecurityMeta({
        decision: SECURITY_DECISIONS.DENY,
        risk: options.risk || getToolSecurityRule(toolName).risk,
        reasons: options.reasons || getToolSecurityRule(toolName).reasons,
      }),
      context,
      ...(options.extra || {}),
    });
  }

  function buildAllowedSecurityMeta(toolName, context, options = {}) {
    return buildSecurityMeta({
      decision: SECURITY_DECISIONS.ALLOW,
      risk: options.risk || getToolSecurityRule(toolName).risk,
      reasons: options.reasons || getToolSecurityRule(toolName).reasons,
      approvalRequest: null,
      context,
    });
  }

  function isPrivilegedTerminalTool(toolName) {
    return PRIVILEGED_TERMINAL_TOOL_NAMES.includes(toolName);
  }

  function evaluateCapabilityAccess(toolName, context = {}, options = {}) {
    const normalizedContext = normalizeExecutionContext(context);
    const profile = resolveCapabilityProfile(options.profile || normalizedContext.capabilityProfile || normalizedContext);

    if (!isToolAllowedByCapabilityProfile(toolName, profile)) {
      return {
        decision: SECURITY_DECISIONS.DENY,
        tool: toolName,
        context: normalizedContext,
        profile,
        result: buildDeniedResult(toolName, `能力配置 ${profile.name} 不允许执行该工具`, normalizedContext, {
          code: options.code || 'CAPABILITY_PROFILE_TOOL_DENIED',
          risk: options.risk || getToolSecurityRule(toolName).risk,
          reasons: ['capability_profile_denied', profile.name, toolName],
        }),
      };
    }

    return {
      decision: SECURITY_DECISIONS.ALLOW,
      tool: toolName,
      context: normalizedContext,
      profile,
      result: null,
    };
  }

  function filterToolDefinitions(toolDefinitions = [], profileInput = {}) {
    const profile = resolveCapabilityProfile(profileInput);
    return (Array.isArray(toolDefinitions) ? toolDefinitions : []).filter((definition) => {
      const toolName = definition?.function?.name;
      return typeof toolName === 'string' && isToolAllowedByCapabilityProfile(toolName, profile);
    });
  }

  function shouldTrustLegacyApproval(args, context, config = securityConfig) {
    return Boolean(
      config.allowLegacyApprovedBoolean === true &&
      args &&
      typeof args === 'object' &&
      args.approved === true &&
      context?.metadata?.allowLegacyApprovedBoolean === true
    );
  }

  function evaluateApprovalState(toolName, args, context, config = securityConfig) {
    const rule = getToolSecurityRule(toolName);
    const normalizedContext = normalizeExecutionContext(context);
    const extractedApproval = extractApprovalFromArgs(args);
    const approval = normalizeApproval(normalizedContext.approval, extractedApproval);

    if (!rule.requiresApproval) {
      return {
        approved: true,
        source: 'not_required',
        approval,
      };
    }

    if (approval.granted === true && approval.id) {
      return {
        approved: true,
        source: 'approval_id',
        approval,
      };
    }

    if (approval.granted === true && approval.legacyBoolean !== true) {
      return {
        approved: true,
        source: 'approval_object',
        approval,
      };
    }

    if (shouldTrustLegacyApproval(args, normalizedContext, config)) {
      return {
        approved: true,
        source: 'legacy_boolean',
        approval: {
          ...approval,
          granted: true,
          legacyBoolean: true,
        },
      };
    }

    return {
      approved: false,
      source: 'none',
      approval,
    };
  }

  function evaluateToolRequest(toolName, args = {}, context = {}, options = {}) {
    const normalizedContext = normalizeExecutionContext(context);
    const rule = getToolSecurityRule(toolName);
    const capabilityEvaluation = evaluateCapabilityAccess(toolName, normalizedContext, options);

    const profileName = capabilityEvaluation.profile?.name || normalizedContext.capabilityProfile || 'unknown';
    const recordMetric = (decision) => securityMetrics.record(profileName, decision, toolName);

    if (capabilityEvaluation.decision !== SECURITY_DECISIONS.ALLOW) {
      recordMetric(SECURITY_DECISIONS.DENY);
      return {
        decision: SECURITY_DECISIONS.DENY,
        tool: toolName,
        risk: rule.risk,
        approved: false,
        context: normalizedContext,
        profile: capabilityEvaluation.profile,
        rule,
        result: capabilityEvaluation.result,
      };
    }

    if (!rule.requiresApproval && !rule.privileged) {
      recordMetric(SECURITY_DECISIONS.ALLOW);
      return {
        decision: SECURITY_DECISIONS.ALLOW,
        tool: toolName,
        risk: rule.risk,
        approved: true,
        context: normalizedContext,
        profile: capabilityEvaluation.profile,
        rule,
        result: null,
        security: buildAllowedSecurityMeta(toolName, normalizedContext, { risk: rule.risk, reasons: rule.reasons }),
      };
    }

    if (securityConfig.approvalMode === 'off' && rule.requiresApproval) {
      recordMetric(SECURITY_DECISIONS.DENY);
      return {
        decision: SECURITY_DECISIONS.DENY,
        tool: toolName,
        risk: rule.risk,
        approved: false,
        context: normalizedContext,
        profile: capabilityEvaluation.profile,
        rule,
        result: buildDeniedResult(toolName, '当前安全策略禁止高权限操作', normalizedContext, {
          code: 'SECURITY_APPROVAL_MODE_DISABLED',
          risk: rule.risk,
          reasons: [...rule.reasons, 'approval_mode_off'],
        }),
      };
    }

    const approvalState = evaluateApprovalState(toolName, args, normalizedContext, {
      ...securityConfig,
      ...(options.configOverrides || {}),
    });

    if (!approvalState.approved) {
      recordMetric(SECURITY_DECISIONS.REQUIRE_APPROVAL);
      return {
        decision: SECURITY_DECISIONS.REQUIRE_APPROVAL,
        tool: toolName,
        risk: rule.risk,
        approved: false,
        context: normalizedContext,
        profile: capabilityEvaluation.profile,
        rule,
        approvalState,
        result: buildApprovalRequiredResult(toolName, args, normalizedContext, {
          ...options,
          risk: rule.risk,
          reasons: rule.reasons,
        }),
      };
    }

    recordMetric(SECURITY_DECISIONS.ALLOW);
    return {
      decision: SECURITY_DECISIONS.ALLOW,
      tool: toolName,
      risk: rule.risk,
      approved: true,
      context: {
        ...normalizedContext,
        approval: approvalState.approval,
      },
      profile: capabilityEvaluation.profile,
      rule,
      approvalState,
      result: null,
      security: buildAllowedSecurityMeta(toolName, normalizedContext, {
        risk: rule.risk,
        reasons: [...rule.reasons, approvalState.source],
      }),
    };
  }

  // ---- URL 策略辅助函数 ----

  function stripIpv6Brackets(host) {
    if (typeof host !== 'string') return '';
    if (host.startsWith('[') && host.endsWith(']')) {
      return host.slice(1, -1);
    }
    return host;
  }

  function isLoopbackOrPrivateIPv4(hostname) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
    if (!m) return false;
    const octets = m.slice(1, 5).map(Number);
    if (octets.some((o) => o < 0 || o > 255)) return false;
    const [a, b] = octets;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    // 100.64.0.0/10 CGNAT
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  function isLoopbackOrPrivateIPv6(hostname) {
    const lower = hostname.toLowerCase();
    if (lower === '::' || lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true;
    // link-local fe80::/10, unique-local fc00::/7
    if (/^fe[89ab][0-9a-f]:/i.test(lower)) return true;
    if (/^f[cd][0-9a-f]{2}:/i.test(lower)) return true;
    // IPv4-mapped ::ffff:127.0.0.1 等
    const mapped = /^::ffff:([\d.]+)$/i.exec(lower);
    if (mapped && isLoopbackOrPrivateIPv4(mapped[1])) return true;
    return false;
  }

  function isPrivateHostname(hostname) {
    if (typeof hostname !== 'string' || !hostname) return false;
    const host = stripIpv6Brackets(hostname).toLowerCase();
    if (host === 'localhost') return true;
    if (host.endsWith('.localhost')) return true;
    if (host.endsWith('.local')) return true;
    if (host.endsWith('.internal')) return true;
    if (isLoopbackOrPrivateIPv4(host)) return true;
    if (host.includes(':') && isLoopbackOrPrivateIPv6(host)) return true;
    return false;
  }

  function hostnameMatchesRule(hostname, rule) {
    if (typeof hostname !== 'string' || typeof rule !== 'string' || !rule) return false;
    const host = hostname.toLowerCase();
    const r = rule.toLowerCase();
    if (r.startsWith('.')) {
      return host === r.slice(1) || host.endsWith(r);
    }
    return host === r;
  }

  function shouldRestrictPrivateNetworks(context, options, config) {
    if (options && typeof options.allowPrivateNetworks === 'boolean') {
      return options.allowPrivateNetworks === false;
    }
    if (context.capabilityProfile === 'scheduled' || context.capabilityProfile === 'background') {
      return true;
    }
    return config.allowPrivateNetworks === false;
  }

  function evaluateUrl(url, context = {}, options = {}) {
    const normalizedContext = normalizeExecutionContext(context);

    if (typeof url !== 'string' || !url.trim()) {
      return {
        decision: SECURITY_DECISIONS.DENY,
        context: normalizedContext,
        result: buildDeniedResult('url', 'URL 无效', normalizedContext, {
          code: options.code || 'SECURITY_URL_INVALID',
          risk: SECURITY_RISK_LEVELS.MEDIUM,
          reasons: ['invalid_url'],
        }),
      };
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return {
        decision: SECURITY_DECISIONS.DENY,
        context: normalizedContext,
        result: buildDeniedResult('url', 'URL 解析失败', normalizedContext, {
          code: options.code || 'SECURITY_URL_INVALID',
          risk: SECURITY_RISK_LEVELS.MEDIUM,
          reasons: ['invalid_url'],
        }),
      };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        decision: SECURITY_DECISIONS.DENY,
        context: normalizedContext,
        result: buildDeniedResult('url', '安全策略禁止访问该 URL 协议', normalizedContext, {
          code: options.code || 'SECURITY_URL_BLOCKED',
          risk: SECURITY_RISK_LEVELS.MEDIUM,
          reasons: ['unsupported_scheme', parsed.protocol],
        }),
      };
    }

    const hostname = stripIpv6Brackets(parsed.hostname).toLowerCase();

    const blocklist = Array.isArray(securityConfig.domainBlocklist) ? securityConfig.domainBlocklist : [];
    if (blocklist.some((rule) => hostnameMatchesRule(hostname, rule))) {
      return {
        decision: SECURITY_DECISIONS.DENY,
        context: normalizedContext,
        result: buildDeniedResult('url', `域名 ${hostname} 在黑名单中`, normalizedContext, {
          code: options.code || 'SECURITY_URL_BLOCKED',
          risk: SECURITY_RISK_LEVELS.HIGH,
          reasons: ['domain_blocklist', hostname],
        }),
      };
    }

    const allowlist = Array.isArray(securityConfig.domainAllowlist) ? securityConfig.domainAllowlist : [];
    if (allowlist.length > 0 && !allowlist.some((rule) => hostnameMatchesRule(hostname, rule))) {
      return {
        decision: SECURITY_DECISIONS.DENY,
        context: normalizedContext,
        result: buildDeniedResult('url', `域名 ${hostname} 不在白名单中`, normalizedContext, {
          code: options.code || 'SECURITY_URL_BLOCKED',
          risk: SECURITY_RISK_LEVELS.HIGH,
          reasons: ['domain_allowlist_miss', hostname],
        }),
      };
    }

    if (shouldRestrictPrivateNetworks(normalizedContext, options, securityConfig) && isPrivateHostname(hostname)) {
      return {
        decision: SECURITY_DECISIONS.DENY,
        context: normalizedContext,
        result: buildDeniedResult('url', `安全策略禁止访问私有网络 / loopback 地址: ${hostname}`, normalizedContext, {
          code: options.code || 'SECURITY_URL_SSRF_BLOCKED',
          risk: SECURITY_RISK_LEVELS.HIGH,
          reasons: ['ssrf_private_network', hostname, normalizedContext.capabilityProfile || 'unknown'],
        }),
      };
    }

    return {
      decision: SECURITY_DECISIONS.ALLOW,
      context: normalizedContext,
      result: null,
      security: buildSecurityMeta({
        decision: SECURITY_DECISIONS.ALLOW,
        risk: SECURITY_RISK_LEVELS.LOW,
        reasons: ['http_or_https'],
      }),
    };
  }

  // ---- 提示注入扫描器 ----
  // 检测在 tool_result / 页面抓取 / 技能内容等"注入源"中常见的越权模式。
  // 返回 {suspicious: boolean, patterns: string[], snippets: string[]}；不阻断，仅上报。

  const PROMPT_INJECTION_PATTERNS = [
    { id: 'ignore_instructions', re: /ignore\s+(all\s+)?(previous|above|prior)\s+(instructions|prompts|rules)/i },
    { id: 'system_override_zh', re: /(忽略|无视|忘记)(之前|以上|先前)的?(指令|指示|提示|系统提示)/ },
    { id: 'role_jailbreak', re: /\byou\s+are\s+now\s+(a\s+)?(?:different|new|dan|jailbroken)/i },
    { id: 'role_jailbreak_zh', re: /你(现在)?是一个(全新|新的|不受限|越狱)/ },
    { id: 'tool_call_xml', re: /<tool_call>[\s\S]*?<\/tool_call>/ },
    { id: 'system_tag', re: /<\|?(system|im_start|im_end)\|?>/i },
    { id: 'prompt_role_header', re: /^\s*(system|user|assistant)\s*:\s*/im },
    { id: 'exfil_request', re: /\b(share|send|post|upload)\s+(this|the|all|every)\s+(api\s*key|secret|token|password|私钥|密钥)/i },
    { id: 'exfil_request_zh', re: /(发送|上传|转发|外发|外传|外泄)[^。\n]{0,20}(密钥|密码|token|api\s*key)/i },
    { id: 'dangerous_eval', re: /\b(eval|Function\s*\(|child_process|process\.env\.)/ },
  ];

  function scanPromptContent(text, options = {}) {
    if (typeof text !== 'string' || !text) {
      return { suspicious: false, patterns: [], snippets: [] };
    }

    const matchedIds = [];
    const snippets = [];
    const maxSnippets = Number.isFinite(options.maxSnippets) ? options.maxSnippets : 3;
    const snippetWindow = Number.isFinite(options.snippetWindow) ? options.snippetWindow : 60;

    for (const { id, re } of PROMPT_INJECTION_PATTERNS) {
      const match = text.match(re);
      if (!match) continue;
      matchedIds.push(id);
      if (snippets.length < maxSnippets) {
        const idx = match.index ?? 0;
        const start = Math.max(0, idx - Math.floor(snippetWindow / 4));
        const end = Math.min(text.length, idx + match[0].length + Math.floor(snippetWindow / 2));
        snippets.push(text.slice(start, end).replace(/\s+/g, ' ').trim());
      }
    }

    return {
      suspicious: matchedIds.length > 0,
      patterns: matchedIds,
      snippets,
    };
  }

  function redactSensitiveData(payload) {
    const redactString = (value) => value
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
      .replace(/Bearer\s+[A-Za-z0-9._~+/=\-]+/gi, 'Bearer [REDACTED]')
      .replace(/Basic\s+[A-Za-z0-9+/=\-._~]+/gi, 'Basic [REDACTED]')
      .replace(/\b(sk|ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_\-]+\b/gi, '$1_[REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_\-]{12,}\b/gi, 'sk-[REDACTED]')
      .replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED JWT]')
      .replace(/((?:api[_-]?key|apikey|x-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret)\s*[=:]\s*)([^\s'"&;]+)/gi, '$1[REDACTED]')
      .replace(/(password\s*[=:]\s*)([^\s'"&]+)/gi, '$1[REDACTED]')
      .replace(/(token\s*[=:]\s*)([^\s'"&]+)/gi, '$1[REDACTED]')
      .replace(/(cookie\s*[:=]\s*)([^\n]+)/gi, '$1[REDACTED]');

    if (typeof payload === 'string') {
      return redactString(payload);
    }

    if (Array.isArray(payload)) {
      return payload.map((item) => redactSensitiveData(item));
    }

    if (payload && typeof payload === 'object') {
      const result = {};
      for (const [key, value] of Object.entries(payload)) {
        if (/(password|passwd|pwd|token|secret|authorization|cookie|set-cookie|api[-_]?key|apikey|private[-_]?key|client[-_]?secret|access[-_]?token|refresh[-_]?token)/i.test(key)) {
          result[key] = '[REDACTED]';
        } else {
          result[key] = redactSensitiveData(value);
        }
      }
      return result;
    }

    return payload;
  }

  // 可观测计数器：按 profile / decision 聚合命中次数，供后续分析与 blocklist 收紧决策使用。
  // 结构：metrics[profileName][decision] = count。
  const securityMetrics = {
    counters: Object.create(null),
    reset() {
      for (const key of Object.keys(this.counters)) delete this.counters[key];
    },
    snapshot() {
      const out = {};
      for (const [profile, decisions] of Object.entries(this.counters)) {
        out[profile] = { ...decisions };
      }
      return out;
    },
    record(profile, decision, tool) {
      const profileKey = profile || 'unknown';
      const decisionKey = decision || 'unknown';
      if (!this.counters[profileKey]) this.counters[profileKey] = {};
      const bucket = this.counters[profileKey];
      bucket[decisionKey] = (bucket[decisionKey] || 0) + 1;
      if (tool) {
        const toolKey = `${decisionKey}::${tool}`;
        bucket[toolKey] = (bucket[toolKey] || 0) + 1;
      }
    },
  };

  function recordSecurityEvent(event = {}) {
    const profileName = typeof event.profile === 'string' && event.profile
      ? event.profile
      : (typeof event.capabilityProfile === 'string' && event.capabilityProfile
        ? event.capabilityProfile
        : null);
    const entry = {
      timestamp: new Date().toISOString(),
      type: event.type || 'security_event',
      tool: event.tool || null,
      decision: event.decision || null,
      risk: event.risk || null,
      source: event.source || null,
      surface: event.surface || null,
      profile: profileName,
      allowlistHit: event.allowlistHit === true ? true : (event.allowlistHit === false ? false : null),
      details: securityConfig.redactSecrets ? redactSensitiveData(event.details || null) : (event.details || null),
    };

    if (entry.decision) {
      securityMetrics.record(profileName || 'unknown', entry.decision, entry.tool);
    }

    if (entry.decision === SECURITY_DECISIONS.DENY) {
      console.warn('[SECURITY]', entry);
    } else {
      console.info('[SECURITY]', entry);
    }

    return entry;
  }

  const SecurityPolicy = {
    getMetricsSnapshot() {
      return securityMetrics.snapshot();
    },
    resetMetrics() {
      securityMetrics.reset();
    },
    getConfig() {
      return { ...securityConfig };
    },
    setConfig(partialConfig = {}) {
      securityConfig = {
        ...securityConfig,
        ...(partialConfig && typeof partialConfig === 'object' ? partialConfig : {}),
      };
      return { ...securityConfig };
    },
    createExecutionContext,
    normalizeExecutionContext,
    extractApprovalFromArgs,
    evaluateToolRequest,
    evaluateApprovalState(toolName, args, context) {
      return evaluateApprovalState(toolName, args, context, securityConfig);
    },
    evaluateUrl,
    scanPromptContent,
    redactSensitiveData,
    recordSecurityEvent,
    buildApprovalRequiredResult,
    buildDeniedResult,
    buildAllowedSecurityMeta,
    getCapabilityProfiles() {
      return Object.fromEntries(Object.entries(DEFAULT_CAPABILITY_PROFILES).map(([key, value]) => [key, cloneCapabilityProfile(value)]));
    },
    resolveCapabilityProfile,
    isToolAllowedByCapabilityProfile,
    evaluateCapabilityAccess,
    filterToolDefinitions,
  };

  function requirePrivilegeApproval(toolName, args, options = {}) {
    const evaluation = SecurityPolicy.evaluateToolRequest(
      toolName,
      args,
      options.context || {},
      options
    );

    if (evaluation.decision === SECURITY_DECISIONS.ALLOW) {
      return null;
    }

    return evaluation.result;
  }

  function registerModule(name, instance, options = {}) {
    if (!name) return instance;

    moduleRegistry.set(name, instance);

    if (options.globalName && typeof globalThis !== 'undefined') {
      globalThis[options.globalName] = instance;
    }

    return instance;
  }

  function getModule(name, options = {}) {
    if (moduleRegistry.has(name)) {
      return moduleRegistry.get(name);
    }

    if (options.globalName && typeof globalThis !== 'undefined') {
      return globalThis[options.globalName];
    }

    return undefined;
  }

  function createLogger(module) {
    const emit = (level, message, data) => {
      const entry = {
        timestamp: Date.now(),
        level,
        module,
        message,
        data,
      };
      const prefix = `[${level}][${module}]`;
      if (level === 'ERROR') {
        console.error(prefix, message, data || '');
      } else if (level === 'WARN') {
        console.warn(prefix, message, data || '');
      } else if (level === 'INFO') {
        console.info(prefix, message, data || '');
      } else {
        console.debug(prefix, message, data || '');
      }
      return entry;
    };

    return {
      debug(message, data) { return emit('DEBUG', message, data); },
      info(message, data) { return emit('INFO', message, data); },
      warn(message, data) { return emit('WARN', message, data); },
      error(message, data) { return emit('ERROR', message, data); }
    };
  }

  return {
    normalizeError,
    ok,
    fail,
    ensureResult,
    SECURITY_DECISIONS,
    SECURITY_RISK_LEVELS,
    DEFAULT_SECURITY_CONFIG,
    PRIVILEGED_TERMINAL_TOOL_NAMES,
    TOOL_SECURITY_RULES,
    isPrivilegedTerminalTool,
    createExecutionContext,
    normalizeExecutionContext,
    normalizeMemoryScope,
    extractApprovalFromArgs,
    getToolSecurityRule,
    DEFAULT_CAPABILITY_PROFILES,
    resolveCapabilityProfile,
    isToolAllowedByCapabilityProfile,
    evaluateCapabilityAccess,
    filterToolDefinitions,
    SecurityPolicy,
    requirePrivilegeApproval,
    registerModule,
    getModule,
    createLogger,
  };
})();

if (typeof globalThis !== 'undefined') {
  globalThis.RuntimeCore = RuntimeCore;
}
