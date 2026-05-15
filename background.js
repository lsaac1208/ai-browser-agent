// ============================================
// Service Worker — 后台调度中心
// ============================================

// 模块加载顺序（有依赖关系，不可随意调整）：
// 0. runtime-core.js → globalThis.RuntimeCore（统一错误/结果/日志基建）
// 1. db.js          → globalThis.MemoryDB（基础存储，被所有模块依赖）
// 2. actions.js     → globalThis.BrowserActions, globalThis.TOOL_DEFINITIONS
// 3. cdp.js         → globalThis.CDPEngine（被 scraper.js 依赖）
// 4. scraper.js     → globalThis.ScraperModule（依赖 CDPEngine）
// 5. enhanced-actions.js → 扩展 BrowserActions（依赖 actions.js）
// 6. vision.js      → globalThis.VisionModule
// 7. agents.js      → globalThis.AgentSystem
// 8. task-queue.js  → globalThis.TaskQueue, globalThis.KeepAliveManager
// 9. workflow.js    → globalThis.WorkflowEngine（依赖 MemoryDB, TaskQueue）
// 10. ai.js         → globalThis.AIEngine（依赖以上所有模块，追加 V2 工具到 TOOL_DEFINITIONS）
// 11. evolution.js  → globalThis.EvoEngine（依赖 MemoryDB）
// 12. terminal-bridge.js → globalThis.TerminalBridge（终端操作桥接）
importScripts('runtime-core.js', 'db.js', 'actions.js', 'cdp.js', 'scraper.js', 'enhanced-actions.js',
              'vision.js', 'agents.js', 'task-queue.js', 'workflow.js', 'ai.js', 'evolution.js',
              'terminal-bridge.js');

const ai = new AIEngine();
const getRuntimeModule = (name, globalName = name) => {
  if (globalThis.RuntimeCore?.getModule) {
    const module = globalThis.RuntimeCore.getModule(name, { globalName });
    if (module) return module;
  }
  return globalThis[globalName];
};

const terminalApprovalRequests = new Map();
const terminalApprovalTickets = new Map();
const TERMINAL_APPROVAL_REQUEST_PREFIX = 'terminalApprovalRequest:';
const TERMINAL_APPROVAL_TICKET_PREFIX = 'terminalApprovalTicket:';

function getBackgroundRuntimeCore() {
  return globalThis.RuntimeCore || null;
}

function getBackgroundRuntimeSecurityPolicy() {
  return getBackgroundRuntimeCore()?.SecurityPolicy || null;
}

function createTerminalApprovalId(prefix = 'approval') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function stableSerialize(value) {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(',')}}`;
}

function sanitizeTerminalArgs(args = {}) {
  if (!args || typeof args !== 'object') return {};
  const sanitized = { ...args };
  delete sanitized.approved;
  delete sanitized.approval;
  delete sanitized.approvalId;
  delete sanitized.executionContext;
  return sanitized;
}

async function readSessionValue(key) {
  if (!chrome.storage?.session?.get) return null;
  try {
    const result = await chrome.storage.session.get(key);
    return result?.[key] || null;
  } catch {
    return null;
  }
}

async function writeSessionValue(key, value) {
  if (!chrome.storage?.session?.set) return;
  try {
    await chrome.storage.session.set({ [key]: value });
  } catch {}
}

async function removeSessionValue(key) {
  if (!chrome.storage?.session?.remove) return;
  try {
    await chrome.storage.session.remove(key);
  } catch {}
}

async function readAllSessionValues() {
  if (!chrome.storage?.session?.get) return {};
  try {
    return await chrome.storage.session.get(null) || {};
  } catch {
    return {};
  }
}

function isApprovalRecordExpired(record, now = Date.now()) {
  return Boolean(record?.expiresAt && Number(record.expiresAt) <= now);
}

async function setApprovalRecord(store, prefix, id, record) {
  store.set(id, record);
  await writeSessionValue(`${prefix}${id}`, record);
}

async function getApprovalRecord(store, prefix, id) {
  if (store.has(id)) {
    const cached = store.get(id);
    if (isApprovalRecordExpired(cached)) {
      await deleteApprovalRecord(store, prefix, id);
      return null;
    }
    return cached;
  }
  const stored = await readSessionValue(`${prefix}${id}`);
  if (stored) {
    if (isApprovalRecordExpired(stored)) {
      await removeSessionValue(`${prefix}${id}`);
      return null;
    }
    store.set(id, stored);
    return stored;
  }
  return null;
}

async function deleteApprovalRecord(store, prefix, id) {
  store.delete(id);
  await removeSessionValue(`${prefix}${id}`);
}

async function pruneApprovalStore(store, prefix, now = Date.now()) {
  let deleted = 0;
  for (const [id, record] of [...store.entries()]) {
    if (isApprovalRecordExpired(record, now)) {
      await deleteApprovalRecord(store, prefix, id);
      deleted++;
    }
  }
  const sessionValues = await readAllSessionValues();
  for (const [key, record] of Object.entries(sessionValues || {})) {
    if (!key.startsWith(prefix)) continue;
    if (isApprovalRecordExpired(record, now)) {
      await removeSessionValue(key);
      const id = key.slice(prefix.length);
      store.delete(id);
      deleted++;
    }
  }
  return deleted;
}

async function cleanupExpiredTerminalApprovals(now = Date.now()) {
  const requests = await pruneApprovalStore(terminalApprovalRequests, TERMINAL_APPROVAL_REQUEST_PREFIX, now);
  const tickets = await pruneApprovalStore(terminalApprovalTickets, TERMINAL_APPROVAL_TICKET_PREFIX, now);
  return { requests, tickets, total: requests + tickets };
}

function summarizeTaskExecution(execution = {}) {
  const steps = Array.isArray(execution.steps) ? execution.steps : [];
  return {
    taskId: execution.taskId || null,
    status: execution.status || 'unknown',
    currentStep: Number(execution.currentStepIndex) || 0,
    totalSteps: steps.length,
    startedAt: execution.startedAt || null,
    updatedAt: execution.updatedAt || null,
    workflowId: execution.workflowId || null,
    scheduleId: execution.scheduleId || null,
    capabilityProfile: execution.capabilityProfile || null,
    snapshotId: execution.snapshotId || null,
    rollbackId: execution.rollbackId || null,
    steps: steps.slice(0, 12).map((step, index) => ({
      id: step.id || `step_${index}`,
      status: step.status || 'pending',
      description: step.description || step.name || step.tool || `步骤 ${index + 1}`,
      tool: step.tool || null,
    })),
  };
}

async function listTaskCenterApprovals() {
  await cleanupExpiredTerminalApprovals();
  return [
    ...[...terminalApprovalRequests.values()].map((record) => ({
      id: record.id,
      kind: 'request',
      tool: record.tool,
      args: record.args || {},
      preview: record.preview || null,
      createdAt: record.createdAt || null,
      expiresAt: record.expiresAt || null,
      context: record.context || null,
    })),
    ...[...terminalApprovalTickets.values()].map((record) => ({
      id: record.id,
      kind: 'ticket',
      tool: record.tool,
      args: record.args || {},
      preview: null,
      createdAt: record.createdAt || null,
      expiresAt: record.expiresAt || null,
      context: record.context || null,
      scope: record.scope || 'once',
    })),
  ].sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
}

async function getTaskCenterSnapshot() {
  const taskQueue = getRuntimeModule('TaskQueue', 'TaskQueue');
  const workflowEngine = getRuntimeModule('WorkflowEngine', 'WorkflowEngine');
  const storage = await chrome.storage.local.get(['task_queue_state', 'action_logs']);
  const persistedTasks = Object.values(storage.task_queue_state || {})
    .filter((execution) => execution && typeof execution === 'object')
    .map(summarizeTaskExecution)
    .sort((a, b) => (Number(b.updatedAt) || Number(b.startedAt) || 0) - (Number(a.updatedAt) || Number(a.startedAt) || 0));

  const activeWorkflowRuns = workflowEngine?.listActiveRuns ? workflowEngine.listActiveRuns() : [];
  const workflowRuns = workflowEngine?.listWorkflowRuns
    ? await workflowEngine.listWorkflowRuns({ limit: 20 })
    : [];
  const workflows = workflowEngine?.listWorkflows ? await workflowEngine.listWorkflows() : [];
  const schedules = workflowEngine?.listSchedules ? await workflowEngine.listSchedules() : [];
  const actionLogs = Array.isArray(storage.action_logs) ? storage.action_logs.slice(-50).reverse() : [];

  return {
    success: true,
    generatedAt: Date.now(),
    tasks: persistedTasks,
    activeTaskCount: persistedTasks.filter((task) => task.status === 'running').length,
    activeWorkflowRuns,
    workflowRuns,
    workflows,
    schedules,
    approvals: await listTaskCenterApprovals(),
    actionLogs,
    queueAvailable: Boolean(taskQueue),
    workflowAvailable: Boolean(workflowEngine),
  };
}

async function runTaskCenterWorkflowAction(action, payload = {}) {
  const workflowEngine = getRuntimeModule('WorkflowEngine', 'WorkflowEngine');
  if (!workflowEngine) {
    return { success: false, message: 'WorkflowEngine 未初始化' };
  }

  if (action === 'getRunDetail') {
    const runRecordId = payload.runRecordId;
    if (!runRecordId) return { success: false, message: 'runRecordId 不能为空' };
    return { success: true, data: await workflowEngine.getWorkflowRunDetail(runRecordId) };
  }

  if (action === 'cancelRun') {
    const target = payload.runId || payload.workflowId;
    if (!target) return { success: false, message: 'runId/workflowId 不能为空' };
    return await workflowEngine.cancelRun(target);
  }

  if (action === 'replayWorkflow') {
    const workflowId = payload.workflowId;
    if (!workflowId) return { success: false, message: 'workflowId 不能为空' };
    return await workflowEngine.replayWorkflow(workflowId, payload.paramValues || {}, {
      capabilityProfile: payload.capabilityProfile || 'workflow',
      executionContext: {
        surface: 'task-center',
        source: 'TaskCenterPanel',
        workflowId,
        userInitiated: true,
      },
    });
  }

  if (action === 'cancelSchedule') {
    const workflowId = payload.workflowId;
    if (!workflowId) return { success: false, message: 'workflowId 不能为空' };
    return await workflowEngine.cancelSchedule(workflowId);
  }

  return { success: false, message: `未知任务中心操作: ${action}` };
}

async function revokeApprovalRecordsBySession(store, prefix, sessionId) {
  let revoked = 0;
  const targetSessionId = sessionId || null;
  const revokedIds = new Set();

  for (const [id, record] of [...store.entries()]) {
    if ((record?.context?.sessionId || null) === targetSessionId) {
      await deleteApprovalRecord(store, prefix, id);
      revokedIds.add(id);
      revoked++;
    }
  }

  const sessionValues = await readAllSessionValues();
  for (const [key, record] of Object.entries(sessionValues || {})) {
    if (!key.startsWith(prefix)) continue;
    if ((record?.context?.sessionId || null) !== targetSessionId) continue;
    const id = key.slice(prefix.length);
    if (!revokedIds.has(id)) revoked++;
    store.delete(id);
    await removeSessionValue(key);
  }

  return revoked;
}

async function revokeTerminalApprovals({ approvalId = null, requestId = null, sessionId = null } = {}) {
  await cleanupExpiredTerminalApprovals();
  let revoked = 0;
  if (approvalId) {
    const existing = await getApprovalRecord(terminalApprovalTickets, TERMINAL_APPROVAL_TICKET_PREFIX, approvalId);
    if (existing) {
      await deleteApprovalRecord(terminalApprovalTickets, TERMINAL_APPROVAL_TICKET_PREFIX, approvalId);
      revoked++;
    }
  }
  if (requestId) {
    const existing = await getApprovalRecord(terminalApprovalRequests, TERMINAL_APPROVAL_REQUEST_PREFIX, requestId);
    if (existing) {
      await deleteApprovalRecord(terminalApprovalRequests, TERMINAL_APPROVAL_REQUEST_PREFIX, requestId);
      revoked++;
    }
  }
  if (sessionId !== null && sessionId !== undefined) {
    revoked += await revokeApprovalRecordsBySession(terminalApprovalRequests, TERMINAL_APPROVAL_REQUEST_PREFIX, sessionId);
    revoked += await revokeApprovalRecordsBySession(terminalApprovalTickets, TERMINAL_APPROVAL_TICKET_PREFIX, sessionId);
  }
  return { success: true, revoked };
}

function createTerminalExecutionContext(context = {}, args = {}) {
  const RuntimeCore = getBackgroundRuntimeCore();
  if (RuntimeCore?.createExecutionContext) {
    return RuntimeCore.createExecutionContext({
      surface: context.surface || 'terminal-panel',
      source: context.source || 'background.js',
      sessionId: context.sessionId,
      conversationId: context.conversationId,
      requestId: context.requestId,
      userInitiated: context.userInitiated !== false,
      approval: context.approval,
      args,
    });
  }

  return {
    surface: context.surface || 'terminal-panel',
    source: context.source || 'background.js',
    sessionId: context.sessionId || null,
    conversationId: context.conversationId || null,
    requestId: context.requestId || null,
    userInitiated: context.userInitiated !== false,
    approval: context.approval || null,
  };
}

function buildApprovalFailure(code, message, extra = {}) {
  const RuntimeCore = getBackgroundRuntimeCore();
  if (RuntimeCore?.fail) {
    return RuntimeCore.fail(code, message, extra);
  }

  return {
    success: false,
    error: { code, message },
    message,
    ...extra,
  };
}

function buildTerminalApprovalEvaluation(tool, args = {}, context = {}) {
  const SecurityPolicy = getBackgroundRuntimeSecurityPolicy();
  if (SecurityPolicy?.evaluateToolRequest) {
    return SecurityPolicy.evaluateToolRequest(tool, args, context, {
      message: '高权限操作需要显式确认。请确认后重试。',
    });
  }

  const approvalResult = getBackgroundRuntimeCore()?.requirePrivilegeApproval
    ? getBackgroundRuntimeCore().requirePrivilegeApproval(tool, args, { context, message: '高权限操作需要显式确认。请确认后重试。' })
    : (['executeLocalCommand', 'sshConnect', 'sshExecute'].includes(tool) && args?.approved !== true
      ? buildApprovalFailure('PRIVILEGED_TOOL_APPROVAL_REQUIRED', '高权限操作需要显式确认。请确认后重试。', { requiresApproval: true, tool })
      : null);

  return {
    decision: approvalResult ? 'require_approval' : 'allow',
    result: approvalResult,
    approvalState: {
      approved: !approvalResult,
    },
  };
}

async function createTerminalApprovalRequest(tool, args = {}, context = {}, evaluation = null) {
  const requestId = createTerminalApprovalId('approval_request');
  const config = getBackgroundRuntimeSecurityPolicy()?.getConfig?.() || getBackgroundRuntimeCore()?.DEFAULT_SECURITY_CONFIG || {};
  const createdAt = Date.now();
  const expiresAt = createdAt + (config.approvalTtlMs || 5 * 60 * 1000);
  const record = {
    id: requestId,
    tool,
    argsSignature: stableSerialize(sanitizeTerminalArgs(args)),
    preview: evaluation?.result?.security?.approvalRequest?.preview || null,
    message: evaluation?.result?.message || '高权限操作需要显式确认。请确认后重试。',
    createdAt,
    expiresAt,
    context: {
      surface: context.surface || 'terminal-panel',
      source: context.source || 'background.js',
      sessionId: context.sessionId || null,
    },
  };
  await setApprovalRecord(terminalApprovalRequests, TERMINAL_APPROVAL_REQUEST_PREFIX, requestId, record);
  return record;
}

async function createTerminalApprovalTicket(requestRecord, confirmationContext = {}) {
  const now = Date.now();
  if (!requestRecord || requestRecord.expiresAt <= now) {
    return buildApprovalFailure('APPROVAL_REQUEST_EXPIRED', '审批请求已过期，请重新确认。', { requiresApproval: true, tool: requestRecord?.tool });
  }

  const approvalId = createTerminalApprovalId('approval_ticket');
  const ticket = {
    id: approvalId,
    requestId: requestRecord.id,
    tool: requestRecord.tool,
    argsSignature: requestRecord.argsSignature,
    createdAt: now,
    expiresAt: requestRecord.expiresAt,
    scope: 'once',
    context: {
      ...requestRecord.context,
      ...confirmationContext,
    },
  };

  await setApprovalRecord(terminalApprovalTickets, TERMINAL_APPROVAL_TICKET_PREFIX, approvalId, ticket);
  await deleteApprovalRecord(terminalApprovalRequests, TERMINAL_APPROVAL_REQUEST_PREFIX, requestRecord.id);

  return {
    success: true,
    approvalId,
    tool: requestRecord.tool,
    expiresAt: ticket.expiresAt,
    scope: ticket.scope,
  };
}

async function consumeTerminalApprovalTicket(approvalId, tool, args = {}) {
  const ticket = await getApprovalRecord(terminalApprovalTickets, TERMINAL_APPROVAL_TICKET_PREFIX, approvalId);
  if (!ticket) return null;

  const now = Date.now();
  if (ticket.expiresAt <= now) {
    await deleteApprovalRecord(terminalApprovalTickets, TERMINAL_APPROVAL_TICKET_PREFIX, approvalId);
    return null;
  }

  if (ticket.tool !== tool) {
    return null;
  }

  const argsSignature = stableSerialize(sanitizeTerminalArgs(args));
  if (ticket.argsSignature !== argsSignature) {
    return null;
  }

  await deleteApprovalRecord(terminalApprovalTickets, TERMINAL_APPROVAL_TICKET_PREFIX, approvalId);
  return ticket;
}

// 长连接处理（用于实时进度推送）
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'chat') {
    let disconnected = false;
    port.onDisconnect.addListener(() => { disconnected = true; });

    port.onMessage.addListener(async (msg) => {
      if (msg.type === 'chat') {
        try {
          // 注：把 port 直接传进去；handleChatWithProgress 通过 onStream
          // 检查 port 状态，断开时主动抛出 PORT_DISCONNECTED，
          // 中断后续 LLM 工具循环，避免用户关 panel 后扩展继续烧 token。
          const result = await handleChatWithProgress(msg.convId, msg.messages, port);
          if (!disconnected) port.postMessage({ type: 'done', result });
        } catch (err) {
          // 断开导致的中止不算 error，静默丢弃即可（用户已离开界面）
          if (err && err.code === 'PORT_DISCONNECTED') return;
          try {
            if (!disconnected) port.postMessage({ type: 'error', message: err.message || '未知错误' });
          } catch {}
        }
      }
    });
  }
});

// 处理来自 SidePanel 的消息（非 chat 的用 sendMessage）
// 注：chat 消息走 port（chrome.runtime.connect），不走 sendMessage。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  if (msg.type === 'getConversations') {
    MemoryDB.getRecentConversations().then(sendResponse);
    return true;
  }

  if (msg.type === 'getConversation') {
    MemoryDB.dbGet('conversations', msg.convId).then(sendResponse);
    return true;
  }

  if (msg.type === 'saveConfig') {
    ai.saveConfig(msg.config).then(() => sendResponse({ success: true }));
    return true;
  }

  if (msg.type === 'getConfig') {
    chrome.storage.local.get(['apiKey', 'apiBase', 'model', 'apiFormat']).then(sendResponse);
    return true;
  }

  if (msg.type === 'getAgentConfigs') {
    AgentSystem.loadConfigs().then(() => {
      const configs = {};
      for (const role of ['planner', 'navigator', 'validator']) {
        configs[role] = {
          model: AgentSystem.configs[role].model || '',
          apiBase: AgentSystem.configs[role].apiBase || '',
          apiKey: AgentSystem.configs[role].apiKey || ''
        };
      }
      sendResponse(configs);
    });
    return true;
  }

  if (msg.type === 'saveAgentConfigs') {
    AgentSystem.saveConfigs(msg.configs).then(() => sendResponse({ success: true }));
    return true;
  }

  if (msg.type === 'getKnowledge') {
    MemoryDB.getKnowledge().then(sendResponse);
    return true;
  }

  if (msg.type === 'getSkills') {
    MemoryDB.getAllSkills().then(sendResponse);
    return true;
  }

  if (msg.type === 'getSkill') {
    MemoryDB.getSkill(msg.id).then(sendResponse);
    return true;
  }

  if (msg.type === 'saveSkill') {
    MemoryDB.saveSkill(msg.skill).then(id => sendResponse({ success: true, id }));
    return true;
  }

  if (msg.type === 'updateSkillContent') {
    MemoryDB.updateSkillContent(msg.id, msg.content).then(s => sendResponse({ success: !!s }));
    return true;
  }

  if (msg.type === 'toggleSkill') {
    MemoryDB.toggleSkill(msg.id, msg.enabled).then(s => sendResponse({ success: !!s }));
    return true;
  }

  if (msg.type === 'deleteConversation') {
    MemoryDB.dbDelete('conversations', msg.convId).then(() => sendResponse({ success: true }));
    return true;
  }

  if (msg.type === 'deleteKnowledge') {
    MemoryDB.dbDelete('knowledge', msg.id).then(() => sendResponse({ success: true }));
    return true;
  }

  if (msg.type === 'deleteSkill') {
    MemoryDB.dbDelete('skills', msg.id).then(() => sendResponse({ success: true }));
    return true;
  }

  // 进化系统消息
  if (msg.type === 'getEvolutionStats') {
    EvoEngine.getEvolutionStats().then(sendResponse);
    return true;
  }

  if (msg.type === 'triggerReflection') {
    EvoEngine.reflect().then(sendResponse);
    return true;
  }

  if (msg.type === 'getExperiences') {
    const limit = msg.limit || 50;
    const read = MemoryDB.listRecentRecords
      ? MemoryDB.listRecentRecords('experiences', { limit })
      : MemoryDB.dbGetAll('experiences').then(exps => (exps || []).sort((a, b) => b.timestamp - a.timestamp).slice(0, limit));
    read.then(sendResponse);
    return true;
  }

  if (msg.type === 'getTaskCenterSnapshot') {
    getTaskCenterSnapshot()
      .then(sendResponse)
      .catch((err) => sendResponse({
        success: false,
        message: err?.message || '读取任务中心失败',
      }));
    return true;
  }

  if (msg.type === 'taskCenterWorkflowAction') {
    runTaskCenterWorkflowAction(msg.action, msg.payload || {})
      .then(sendResponse)
      .catch((err) => sendResponse({
        success: false,
        message: err?.message || '执行任务中心操作失败',
      }));
    return true;
  }

  if (msg.type === 'submitFeedback') {
    MemoryDB.dbGet('experiences', msg.expId).then(async (exp) => {
      if (exp) {
        exp.userFeedback = msg.feedback;
        await MemoryDB.dbPut('experiences', exp);
        sendResponse({ success: true });
      } else {
        sendResponse({ success: false });
      }
    });
    return true;
  }

  if (msg.type === 'requestTerminalApproval') {
    (async () => {
      try {
        const tool = msg.tool;
        const args = sanitizeTerminalArgs(msg.args || {});
        const executionContext = createTerminalExecutionContext(msg.context || {}, args);
        const evaluation = buildTerminalApprovalEvaluation(tool, args, executionContext);

        if (evaluation.decision === 'allow') {
          sendResponse({
            success: true,
            decision: 'allow',
            tool,
            security: evaluation.security || null,
          });
          return;
        }

        if (evaluation.decision === 'deny') {
          sendResponse(evaluation.result || buildApprovalFailure('SECURITY_POLICY_DENIED', '安全策略已拒绝本次操作', { tool }));
          return;
        }

        const requestRecord = await createTerminalApprovalRequest(tool, args, executionContext, evaluation);
        sendResponse({
          ...(evaluation.result || buildApprovalFailure('PRIVILEGED_TOOL_APPROVAL_REQUIRED', '高权限操作需要显式确认。请确认后重试。', { requiresApproval: true, tool })),
          decision: 'require_approval',
          requestId: requestRecord.id,
          expiresAt: requestRecord.expiresAt,
          approvalRequest: {
            tool,
            preview: requestRecord.preview,
            scopeOptions: ['once'],
            expiresAt: requestRecord.expiresAt,
          },
        });
      } catch (err) {
        sendResponse(buildApprovalFailure('APPROVAL_REQUEST_FAILED', err.message || '创建审批请求失败'));
      }
    })();
    return true;
  }

  if (msg.type === 'confirmTerminalApproval') {
    (async () => {
      try {
        const requestId = msg.requestId;
        const requestRecord = await getApprovalRecord(terminalApprovalRequests, TERMINAL_APPROVAL_REQUEST_PREFIX, requestId);
        if (!requestRecord) {
          sendResponse(buildApprovalFailure('APPROVAL_REQUEST_NOT_FOUND', '审批请求不存在或已过期。', { requiresApproval: true }));
          return;
        }

        const result = await createTerminalApprovalTicket(requestRecord, msg.context || {});
        sendResponse(result);
      } catch (err) {
        sendResponse(buildApprovalFailure('APPROVAL_CONFIRMATION_FAILED', err.message || '审批确认失败'));
      }
    })();
    return true;
  }

  if (msg.type === 'revokeTerminalApprovals') {
    revokeTerminalApprovals({
      approvalId: msg.approvalId || null,
      requestId: msg.requestId || null,
      sessionId: msg.sessionId ?? null,
    }).then(sendResponse);
    return true;
  }

  if (msg.type === 'cleanupExpiredTerminalApprovals') {
    cleanupExpiredTerminalApprovals().then((result) => sendResponse({ success: true, ...result }));
    return true;
  }

  // 终端工具消息
  if (msg.type === 'executeTerminalTool') {
    (async () => {
      try {
        if (!globalThis.TerminalBridge) {
          sendResponse({ success: false, message: '终端功能未加载' });
          return;
        }
        
        const { tool } = msg;
        const args = msg.args || {};
        const executionContext = createTerminalExecutionContext(msg.context || {}, args);
        let effectiveArgs = { ...args };

        if (typeof effectiveArgs.approvalId === 'string' && effectiveArgs.approvalId) {
          const ticket = await consumeTerminalApprovalTicket(effectiveArgs.approvalId, tool, effectiveArgs);
          if (!ticket) {
            sendResponse(buildApprovalFailure('INVALID_APPROVAL_TOKEN', '审批凭证无效或已过期，请重新确认。', { requiresApproval: true, tool }));
            return;
          }

          effectiveArgs = {
            ...sanitizeTerminalArgs(effectiveArgs),
            approved: true,
            approval: {
              id: ticket.id,
              granted: true,
              scope: ticket.scope,
              approvedAt: ticket.createdAt,
              source: 'background.js',
            },
          };
        }

        let result;
        const evaluation = buildTerminalApprovalEvaluation(tool, effectiveArgs, executionContext);
        if (evaluation.decision !== 'allow') {
          sendResponse(evaluation.result || buildApprovalFailure('PRIVILEGED_TOOL_APPROVAL_REQUIRED', '高权限操作需要显式确认。请确认后重试。', { requiresApproval: true, tool }));
          return;
        }

        const approved = evaluation.approvalState?.approved === true;
        
        switch (tool) {
          case 'checkTerminalAvailable':
            const available = await TerminalBridge.isAvailable();
            result = { success: true, available };
            break;
          case 'executeLocalCommand':
            result = await TerminalBridge.executeLocal(effectiveArgs.command, {
              cwd: effectiveArgs.cwd,
              timeout: effectiveArgs.timeout,
              approved,
              executionContext,
            });
            break;
          case 'sshConnect':
            result = await TerminalBridge.sshConnect({ ...sanitizeTerminalArgs(effectiveArgs), approved, executionContext });
            break;
          case 'sshExecute':
            result = await TerminalBridge.sshExecute(effectiveArgs.sessionId, effectiveArgs.command, { approved, executionContext });
            break;
          case 'sshDisconnect':
            result = await TerminalBridge.sshDisconnect(effectiveArgs.sessionId);
            break;
          case 'listSSHSessions':
            result = await TerminalBridge.listSSHSessions();
            break;
          default:
            result = { success: false, message: `未知终端工具: ${tool}` };
        }
        
        sendResponse(result);
      } catch (err) {
        sendResponse({ success: false, message: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'pageContent') {
    sendResponse({ received: true });
    return false;
  }

  // 跨页面数据聚合
  if (msg.type === 'aggregateData') {
    (async () => {
      try {
        const { urls, extractConfig } = msg;
        const allData = [];
        for (let i = 0; i < urls.length; i++) {
          // 通知 Side Panel 进度
          chrome.runtime.sendMessage({
            type: 'aggregateProgress',
            current: i + 1,
            total: urls.length,
            collected: allData.length,
            url: urls[i]
          }).catch(() => {});

          // 获取当前活动标签页
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) continue;

          // 导航到目标 URL
          await chrome.tabs.update(tab.id, { url: urls[i] });
          // 等待页面加载
          await new Promise(resolve => {
            const listener = (tabId, info) => {
              if (tabId === tab.id && info.status === 'complete') {
                chrome.tabs.onUpdated.removeListener(listener);
                resolve();
              }
            };
            chrome.tabs.onUpdated.addListener(listener);
            setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(); }, 15000);
          });

          // 提取数据
          if (extractConfig.type === 'table' && extractConfig.selector) {
            const result = await globalThis.ScraperModule.extractTable(tab.id, { selector: extractConfig.selector });
            if (result.success && result.data) allData.push(...result.data);
          } else if (extractConfig.type === 'list' && extractConfig.selector) {
            const result = await globalThis.ScraperModule.extractList(tab.id, { selector: extractConfig.selector });
            if (result.success && result.data) allData.push(...result.data);
          } else if (extractConfig.type === 'structured' && extractConfig.schema) {
            const result = await globalThis.ScraperModule.extractStructured(tab.id, { schema: extractConfig.schema });
            if (result.success && result.data) allData.push(result.data);
          }
        }
        sendResponse({ success: true, data: allData, totalPages: urls.length, totalRecords: allData.length });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 任务进度转发到 Side Panel
  if (msg.type === 'taskProgress') {
    // 直接转发给所有监听者（Side Panel）
    chrome.runtime.sendMessage(msg).catch(() => {});
    sendResponse({ received: true });
    return false;
  }
});

async function handleChat(convId, messages) {
  // 保存用户消息
  const lastMsg = messages[messages.length - 1];
  if (lastMsg.role === 'user') {
    await MemoryDB.saveMessage(convId, 'user', lastMsg.content);
  }

  // 查找相关历史经验，注入上下文
  const relevantExps = await EvoEngine.findRelevantExperiences(lastMsg.content, 5);
  let expHint = '';
  if (relevantExps.length > 0) {
    const expSummaries = relevantExps.map(e => {
      const actions = (e.actions || []).map(a => a.name).join(' → ');
      return `- [${e.outcome}] "${e.userInput}" → ${actions}`;
    }).join('\n');
    expHint = `\n[系统: 以下是相关的历史经验供参考]\n${expSummaries}`;
    messages = [
      ...messages.slice(0, -1),
      { role: 'user', content: lastMsg.content + expHint }
    ];
  }

  const result = await ai.chat(messages, null, {
    surface: 'assistant-chat',
    source: 'background.js',
    conversationId: convId,
    userInitiated: true,
  });

  // 保存 AI 回复
  await MemoryDB.saveMessage(convId, 'assistant', result.content);

  // 记录经验到经验池
  const experience = {
    userInput: lastMsg.content,
    intent: extractIntent(lastMsg.content),
    actions: (result.toolResults || []).map(tr => ({
      name: tr.name,
      params: tr.args,
      result: tr.result,
      success: tr.result && tr.result.success
    })),
    outcome: determineOutcome(result.toolResults),
    skillsUsed: [],
    context: { convId, timestamp: Date.now() }
  };
  await EvoEngine.recordExperience(experience);

  // 每 20 次交互触发一次自反思
  const expCount = MemoryDB.countRecords
    ? await MemoryDB.countRecords('experiences')
    : ((await MemoryDB.dbGetAll('experiences')) || []).length;
  if (expCount > 0 && expCount % 20 === 0) {
    EvoEngine.reflect().catch(() => {}); // 异步反思，不阻塞
  }

  return result;
}

async function handleChatWithProgress(convId, messages, port) {
  const lastMsg = messages[messages.length - 1];
  const input = lastMsg.content || '';

  // 监听 port 断开：用户关闭 sidepanel / SW 重启时，
  // 把 cancelled 翻成 true；下一次 onStream 触发时立即抛出 PORT_DISCONNECTED
  // 中断 LLM 工具循环，避免后台空跑、白烧 token。
  let cancelled = false;
  const cancelListener = () => { cancelled = true; };
  if (port && port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
    port.onDisconnect.addListener(cancelListener);
  }

  // 简单对话跳过经验搜索，直接调 AI
  const isSimpleChat = !/打开|关闭|标签|书签|历史|截图|下载|通知|提醒|分组|搜索|整理|注入|技能|学习|记住|窗口|页面|总结|摘要|点击|输入|滚动|悬停|导航|前进|后退|刷新|提取|表格|列表|导出|cookie|朗读|清除|阅读列表|扩展|管理|静音|工作流|任务|计划|调度|聚合|CDP/i.test(input);

  // 保存用户消息（异步不阻塞）
  if (lastMsg.role === 'user') {
    MemoryDB.saveMessage(convId, 'user', lastMsg.content).catch(() => {});
  }

  // 只在需要工具时才搜索经验
  if (!isSimpleChat) {
    const relevantExps = await EvoEngine.findRelevantExperiences(input, 5);
    if (relevantExps.length > 0) {
      const expSummaries = relevantExps.map(e => {
        const actions = (e.actions || []).map(a => a.name).join(' → ');
        return `- [${e.outcome}] "${e.userInput}" → ${actions}`;
      }).join('\n');
      const expHint = `\n[系统: 以下是相关的历史经验供参考]\n${expSummaries}`;
      messages = [
        ...messages.slice(0, -1),
        { role: 'user', content: input + expHint }
      ];
    }
  }

  // 通过 onStream 回调将进度推送到 port。
  // 同时检查 cancelled 标志：一旦 port 已断开，这一轮工具循环结束后立即抛出，
  // 让 ai.chat 在 finally 中释放 KeepAlive 然后传播错误。
  const onStream = (event) => {
    if (cancelled) {
      const err = new Error('Port disconnected, aborting chat');
      err.code = 'PORT_DISCONNECTED';
      throw err;
    }
    try { port.postMessage(event); } catch (e) { /* port 已断开 */ }
  };

  let result;
  try {
    result = await ai.chat(messages, onStream, {
      surface: 'assistant-chat',
      source: 'background.js',
      conversationId: convId,
      userInitiated: true,
    });
  } finally {
    // 解除监听器，避免 port 长寿时累积闭包引用
    if (port && port.onDisconnect && typeof port.onDisconnect.removeListener === 'function') {
      try { port.onDisconnect.removeListener(cancelListener); } catch {}
    }
  }

  // 用户已断开时不写入对话历史 / 经验 — 否则保存的是"幽灵对话",
  // 后续会被检索到并污染上下文与进化系统。
  if (cancelled) {
    return result;
  }

  // 后台异步保存，不阻塞响应返回
  (async () => {
    try {
      await MemoryDB.saveMessage(convId, 'assistant', result.content);
      const experience = {
        userInput: lastMsg.content,
        intent: extractIntent(lastMsg.content),
        actions: (result.toolResults || []).map(tr => ({
          name: tr.name, params: tr.args, result: tr.result, success: tr.result && tr.result.success
        })),
        outcome: determineOutcome(result.toolResults),
        skillsUsed: [],
        context: { convId, timestamp: Date.now() }
      };
      await EvoEngine.recordExperience(experience);
      const expCount = MemoryDB.countRecords
        ? await MemoryDB.countRecords('experiences')
        : ((await MemoryDB.dbGetAll('experiences')) || []).length;
      if (expCount > 0 && expCount % 20 === 0) EvoEngine.reflect().catch(() => {});
    } catch (e) { /* 后台保存失败不影响用户体验 */ }
  })();

  return result;
}


// 简单意图提取
function extractIntent(input) {
  const patterns = [
    { re: /关闭|关掉|close/i, intent: '关闭标签页' },
    { re: /打开|open|访问/i, intent: '打开页面' },
    { re: /书签|bookmark/i, intent: '书签管理' },
    { re: /历史|history/i, intent: '历史搜索' },
    { re: /截图|screenshot/i, intent: '截图' },
    { re: /下载|download/i, intent: '下载' },
    { re: /提醒|remind|alarm/i, intent: '设置提醒' },
    { re: /分组|group/i, intent: '标签页分组' },
    { re: /总结|summarize|摘要/i, intent: '页面总结' },
    { re: /技能|skill|学习|teach/i, intent: '技能管理' },
    { re: /通知|notify/i, intent: '发送通知' },
    { re: /终端|命令|执行|shell|bash|cmd|run/i, intent: '终端操作' },
    { re: /ssh|远程服务器|连接服务器|远程连接/i, intent: 'SSH连接' },
  ];
  for (const { re, intent } of patterns) {
    if (re.test(input)) return intent;
  }
  return '通用对话';
}

// 判断操作结果
function determineOutcome(toolResults = []) {
  if (!toolResults.length) return 'success';
  const allSuccess = toolResults.every(tr => tr.result && tr.result.success);
  const anySuccess = toolResults.some(tr => tr.result && tr.result.success);
  if (allSuccess) return 'success';
  if (anySuccess) return 'partial';
  return 'failure';
}

// ============================================
// 右键菜单系统 v2
// ============================================

/**
 * 注册右键菜单。
 * 先 removeAll 清理旧菜单，再重建，防止 SW 重启导致的重复 / 缺失。
 */
function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    if (chrome.runtime.lastError) { /* ignore */ }

    // ── 父节点（所有场景均显示）
    chrome.contextMenus.create({
      id: 'ai-parent',
      title: 'AI Browser Agent',
      contexts: ['all']
    });

    // ── 选中文本
    chrome.contextMenus.create({ id: 'ai-summarize-selection', parentId: 'ai-parent',
      title: '📝 总结选中内容', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'ai-explain-selection', parentId: 'ai-parent',
      title: '💡 解释选中内容', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'ai-translate-selection', parentId: 'ai-parent',
      title: '🌐 翻译选中内容', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'ai-search-selection', parentId: 'ai-parent',
      title: '🔍 搜索相关信息', contexts: ['selection'] });

    // ── 链接
    chrome.contextMenus.create({ id: 'ai-bookmark-link', parentId: 'ai-parent',
      title: '� 收藏此链接', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'ai-open-summarize-link', parentId: 'ai-parent',
      title: '📖 打开链接并总结', contexts: ['link'] });

    // ── 图片
    chrome.contextMenus.create({ id: 'ai-analyze-image', parentId: 'ai-parent',
      title: '🖼️ AI 分析此图片', contexts: ['image'] });
    chrome.contextMenus.create({ id: 'ai-download-image', parentId: 'ai-parent',
      title: '⬇️ 下载此图片', contexts: ['image'] });

    // ── 页面 / 框架
    chrome.contextMenus.create({ id: 'ai-summarize-page', parentId: 'ai-parent',
      title: '📄 AI 总结此页面', contexts: ['page', 'frame'] });
    chrome.contextMenus.create({ id: 'ai-extract-page', parentId: 'ai-parent',
      title: '📊 AI 提取页面数据', contexts: ['page', 'frame'] });
    chrome.contextMenus.create({ id: 'ai-translate-page', parentId: 'ai-parent',
      title: '🌐 翻译此页面', contexts: ['page', 'frame'] });
    chrome.contextMenus.create({ id: 'ai-screenshot-page', parentId: 'ai-parent',
      title: '📷 截图当前页面', contexts: ['page', 'frame'] });
    chrome.contextMenus.create({ id: 'ai-save-knowledge', parentId: 'ai-parent',
      title: '🧠 保存页面为知识', contexts: ['page', 'frame'] });
  });
}

// 安装 / 更新时注册
chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  // 播种内置技能（如"截图与下载硬规则"）
  // onInstalled 在首次安装 + 每次更新都会触发，ensureBuiltinSkills 自己幂等
  MemoryDB.ensureBuiltinSkills?.().catch((err) => {
    console.warn('[background] ensureBuiltinSkills on install failed:', err);
  });
});
// SW 每次激活时也注册（防止 SW 重启后菜单与 onClicked 处理器脱钩）
setupContextMenus();
// SW 冷启动也做一次播种——覆盖"扩展已安装但在引入此功能前就装好"的老用户；
// 函数本身是幂等 skip-if-exists，重复调用零副作用。
MemoryDB.ensureBuiltinSkills?.().catch((err) => {
  console.warn('[background] ensureBuiltinSkills on activation failed:', err);
});

// ── 右键菜单点击处理 ──────────────────────────────────────
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const pageUrl   = tab?.url   || info.pageUrl || '';
  const pageTitle = tab?.title || '';
  const sel       = info.selectionText || '';
  let command = '';

  switch (info.menuItemId) {
    // 选中文本
    case 'ai-summarize-selection':
      command = `请用简洁的中文总结以下内容，列出主要观点：\n\n${sel}`;
      break;
    case 'ai-explain-selection':
      command = `请详细解释以下内容，包括背景和含义：\n\n${sel}`;
      break;
    case 'ai-translate-selection':
      command = `请翻译以下内容（中文翻英文，英文翻中文，其他语言翻中文）：\n\n${sel}`;
      break;
    case 'ai-search-selection':
      command = `请搜索并汇总关于以下内容的相关信息：\n\n${sel}`;
      break;

    // 链接
    case 'ai-bookmark-link':
      command = `请将这个链接添加到书签收藏夹：${info.linkUrl}`;
      break;
    case 'ai-open-summarize-link':
      command = `请打开这个链接并总结页面主要内容：${info.linkUrl}`;
      break;

    // 图片
    case 'ai-analyze-image':
      command = `请分析并描述这张图片：${info.srcUrl}`;
      break;
    case 'ai-download-image':
      command = `请下载这张图片：${info.srcUrl}`;
      break;

    // 页面
    case 'ai-summarize-page':
      command = `请获取当前页面「${pageTitle}」的内容并总结要点。页面地址：${pageUrl}`;
      break;
    case 'ai-extract-page':
      command = `请提取当前页面「${pageTitle}」的主要数据（表格、列表、关键数字等）。页面地址：${pageUrl}`;
      break;
    case 'ai-translate-page':
      command = `请将当前页面「${pageTitle}」的内容翻译成中文并汇总。页面地址：${pageUrl}`;
      break;
    case 'ai-screenshot-page':
      command = `请截取当前页面的截图`;
      break;
    case 'ai-save-knowledge':
      command = `请获取当前页面「${pageTitle}」的内容，提取重要知识点并保存到记忆系统。页面地址：${pageUrl}`;
      break;
  }

  if (!command) return;

  // 1. 先写入 storage（sidepanel 的 storage.onChanged 会立即拦截到）
  await chrome.storage.local.set({
    pendingContextMenuCommand: command,
    pendingCommandTimestamp: Date.now()
  });

  // 2. 打开 / 聚焦侧边栏
  try {
    await chrome.sidePanel.open({ tabId: tab.id });
  } catch (e) { /* 可能已打开或权限问题，忽略 */ }

  // 3. 尝试发送 runtime 消息作为触发信号（对已加载面板的追加保障）
  //    storage.onChanged 是主路径，此处仅为额外保障
  const tryNotify = (attempt) => {
    chrome.runtime.sendMessage({ type: 'executeContextMenuCommand', command })
      .catch(() => {
        // 面板可能还在加载中，最多重试 3 次（间隔 300ms）
        if (attempt < 3) {
          setTimeout(() => tryNotify(attempt + 1), 300);
        }
      });
  };
  setTimeout(() => tryNotify(1), 200);
});
