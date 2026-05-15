/**
 * Workflow Engine — 工作流模板管理
 * 支持保存、加载、重放和调度自动化工作流
 */

const workflowLogger = globalThis.RuntimeCore?.createLogger('WorkflowEngine') || {
  debug: (...args) => console.debug(...args),
  info: (...args) => console.info(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args)
};

function workflowOk(data, extra = {}) {
  return globalThis.RuntimeCore ? globalThis.RuntimeCore.ok(data, extra) : { success: true, data, ...extra };
}

function workflowFail(code, message, extra = {}) {
  return globalThis.RuntimeCore
    ? globalThis.RuntimeCore.fail(code, message, extra)
    : { success: false, error: { code, message, details: extra.details, retryable: extra.retryable === true }, message, ...extra };
}

function workflowEnsureResult(result, code, message) {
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

function workflowClone(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function createWorkflowExecutionContext(executionContext = {}, extra = {}) {
  if (globalThis.RuntimeCore?.createExecutionContext) {
    return globalThis.RuntimeCore.createExecutionContext({
      surface: executionContext.surface || extra.surface || 'workflow',
      source: executionContext.source || extra.source || 'WorkflowEngine',
      sessionId: executionContext.sessionId,
      conversationId: executionContext.conversationId,
      requestId: executionContext.requestId,
      workflowId: executionContext.workflowId || extra.workflowId,
      scheduleId: executionContext.scheduleId || extra.scheduleId,
      runId: executionContext.runId || extra.runId,
      snapshotId: executionContext.snapshotId || extra.snapshotId,
      rollbackId: executionContext.rollbackId || extra.rollbackId,
      userInitiated: executionContext.userInitiated === true,
      capabilityProfile: executionContext.capabilityProfile || extra.capabilityProfile,
      memoryScope: executionContext.memoryScope || extra.memoryScope,
      isolated: executionContext.isolated === true || extra.isolated === true,
      metadata: {
        ...(executionContext.metadata || {}),
        ...(extra.metadata || {}),
      },
      approval: executionContext.approval,
    });
  }

  return {
    surface: executionContext.surface || extra.surface || 'workflow',
    source: executionContext.source || extra.source || 'WorkflowEngine',
    sessionId: executionContext.sessionId || null,
    conversationId: executionContext.conversationId || null,
    requestId: executionContext.requestId || null,
    workflowId: executionContext.workflowId || extra.workflowId || null,
    scheduleId: executionContext.scheduleId || extra.scheduleId || null,
    runId: executionContext.runId || extra.runId || null,
    snapshotId: executionContext.snapshotId || extra.snapshotId || null,
    rollbackId: executionContext.rollbackId || extra.rollbackId || null,
    userInitiated: executionContext.userInitiated === true,
    capabilityProfile: executionContext.capabilityProfile || extra.capabilityProfile || 'workflow',
    memoryScope: executionContext.memoryScope || extra.memoryScope || null,
    isolated: executionContext.isolated === true || extra.isolated === true,
    metadata: {
      ...(executionContext.metadata || {}),
      ...(extra.metadata || {}),
    },
    approval: executionContext.approval || null,
  };
}

function normalizeScheduledCapabilityProfile(profile) {
  return profile === 'readonly' ? 'readonly' : 'scheduled';
}

function summarizeWorkflowResult(result) {
  return {
    resultCount: Array.isArray(result?.results) ? result.results.length : 0,
    cancelled: result?.cancelled === true,
    requiresApproval: result?.requiresApproval === true,
  };
}

async function saveWorkflowRunRecord(input) {
  if (!globalThis.MemoryDB?.dbPut) return null;
  const finishedAt = Number.isFinite(input.finishedAt) ? input.finishedAt : Date.now();
  const startedAt = Number.isFinite(input.startedAt) ? input.startedAt : finishedAt;
  const record = {
    id: `wfr_${finishedAt}_${Math.random().toString(36).slice(2, 8)}`,
    runId: input.runId || null,
    workflowId: input.workflowId,
    workflowName: input.workflowName || input.workflowId,
    taskId: input.taskId || null,
    scheduleId: input.scheduleId || null,
    status: input.status,
    success: input.success === true,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt),
    createdAt: finishedAt,
    capabilityProfile: input.capabilityProfile || null,
    snapshotId: input.snapshotId || null,
    rollbackId: input.rollbackId || null,
    message: input.message || null,
    errorCode: input.errorCode || null,
    failedStep: input.failedStep || null,
    resultSummary: input.resultSummary || null,
  };
  try {
    await globalThis.MemoryDB.dbPut('workflow_runs', record);
    if (globalThis.MemoryDB.cleanupMemoryStore) {
      await globalThis.MemoryDB.cleanupMemoryStore('workflow_runs', { maxEntries: 200, timestampField: 'createdAt' }).catch(() => null);
    }
  } catch (err) {
    workflowLogger.warn('保存工作流运行记录失败', err);
    return null;
  }
  return record;
}

const WorkflowEngine = {
  // runId -> { workflowId, taskId, startedAt, status, cancellationRequested }
  _activeRuns: new Map(),
  // 预先申请的取消令牌：在 alarm 触发前就可以写入；replayWorkflow 启动时消费。
  _pendingCancellations: new Set(),

  /**
   * 申请取消某个 runId / workflowId 的后续执行。
   * - 若 runId 当前处于 _activeRuns 中且有 taskId，会联动 TaskQueue.cancel。
   * - 若 runId 尚未启动（例如定时任务尚未 fire），会加入 _pendingCancellations。
   */
  async cancelRun(runIdOrWorkflowId) {
    if (!runIdOrWorkflowId) {
      return workflowFail('WORKFLOW_CANCEL_INVALID_ID', 'runId/workflowId 不能为空');
    }
    const target = String(runIdOrWorkflowId);
    const active = this._activeRuns.get(target)
      || [...this._activeRuns.values()].find((run) => run.workflowId === target);

    if (active) {
      active.cancellationRequested = true;
      if (active.taskId && globalThis.TaskQueue?.cancel) {
        try { await globalThis.TaskQueue.cancel(active.taskId); } catch {}
      }
      return workflowOk({ runId: active.runId, taskId: active.taskId, cancelled: true });
    }

    this._pendingCancellations.add(target);
    return workflowOk({ runId: target, cancelled: true, pending: true });
  },

  /**
   * 列出当前活跃的 run（调度观测面板可使用）
   */
  listActiveRuns() {
    return [...this._activeRuns.values()].map((run) => ({
      runId: run.runId,
      workflowId: run.workflowId,
      taskId: run.taskId,
      startedAt: run.startedAt,
      status: run.status,
      cancellationRequested: run.cancellationRequested === true,
    }));
  },

  /**
   * 保存工作流到 IndexedDB
   * @param {{ name: string, steps: WorkflowStep[], parameters?: string[] }} workflow
   * @returns {Promise<{ success: boolean, id?: string, message?: string }>}
   */
  async saveWorkflow({ name, steps, parameters, capabilityProfile = null, memoryScope = null }) {
    try {
      const id = `wf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const workflow = {
        id,
        name: name || '未命名工作流',
        steps: (steps || []).map(s => ({
          action: s.action || '',
          params: s.params || {},
          description: s.description || '',
          expectedOutcome: s.expectedOutcome || ''
        })),
        parameters: parameters || [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastRunAt: null,
        runCount: 0,
        capabilityProfile,
        memoryScope,
        lastSnapshotId: null,
        lastRollbackId: null,
      };
      await globalThis.MemoryDB.dbPut('workflows', workflow);
      return workflowOk({ id }, { id });
    } catch (err) {
      workflowLogger.error('保存工作流失败', err);
      return workflowFail('WORKFLOW_SAVE_FAILED', `保存工作流失败: ${err.message}`);
    }
  },

  /**
   * 重放工作流：加载、替换参数、提交到 TaskQueue
   * @param {string} workflowId
   * @param {object} [paramValues] - 参数值映射 { placeholder: value }
   * @returns {Promise<{ success: boolean, results?: any[], message?: string }>}
   */
  async replayWorkflow(workflowId, paramValues, replayOptions = {}) {
    try {
      const workflow = await globalThis.MemoryDB.dbGet('workflows', workflowId);
      if (!workflow) {
        return workflowFail('WORKFLOW_NOT_FOUND', `工作流不存在: ${workflowId}`);
      }

      // 替换参数占位符
      let steps = workflow.steps.map(s => ({
        id: `step_${Math.random().toString(36).slice(2, 8)}`,
        description: s.description,
        expectedOutcome: s.expectedOutcome,
        action: s.action,
        params: JSON.parse(JSON.stringify(s.params))
      }));

      if (paramValues && typeof paramValues === 'object') {
        steps = this._replaceParams(steps, paramValues);
      }

      const isScheduledReplay = replayOptions.scheduleId || replayOptions.executionContext?.userInitiated === false;
      const requestedCapabilityProfile = replayOptions.capabilityProfile || workflow.capabilityProfile || (isScheduledReplay ? 'scheduled' : 'workflow');
      const capabilityProfile = isScheduledReplay ? normalizeScheduledCapabilityProfile(requestedCapabilityProfile) : requestedCapabilityProfile;
      const executionContext = createWorkflowExecutionContext(replayOptions.executionContext || {}, {
        workflowId,
        scheduleId: replayOptions.scheduleId,
        runId: replayOptions.runId || `workflow_run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        capabilityProfile,
        memoryScope: replayOptions.memoryScope || workflow.memoryScope || replayOptions.executionContext?.memoryScope,
        isolated: replayOptions.isolated !== false,
        source: replayOptions.executionContext?.source || (replayOptions.scheduleId ? 'WorkflowEngine.onAlarmFired' : 'WorkflowEngine.replayWorkflow'),
        metadata: {
          workflowName: workflow.name,
          paramValues: workflowClone(paramValues || {}),
        },
      });

      const startedAt = Date.now();
      let snapshotId = executionContext.snapshotId || null;
      let rollbackId = executionContext.rollbackId || null;

      if (globalThis.MemoryDB?.saveSnapshot) {
        const snapshot = await globalThis.MemoryDB.saveSnapshot({
          type: 'execution',
          workflowId,
          executionContext,
          scope: executionContext.memoryScope || workflow.memoryScope || null,
          state: {
            steps: workflowClone(steps),
            paramValues: workflowClone(paramValues || {}),
          },
          metadata: {
            source: 'WorkflowEngine.replayWorkflow',
            workflowName: workflow.name,
            capabilityProfile: executionContext.capabilityProfile,
          },
        });
        snapshotId = snapshot.id;
        executionContext.snapshotId = snapshot.id;
      }

      if (globalThis.MemoryDB?.createRollbackPoint) {
        const rollback = await globalThis.MemoryDB.createRollbackPoint({
          workflowId,
          executionContext,
          scope: executionContext.memoryScope || workflow.memoryScope || null,
          state: {
            steps: workflowClone(steps),
            paramValues: workflowClone(paramValues || {}),
          },
          metadata: {
            source: 'WorkflowEngine.replayWorkflow',
            workflowName: workflow.name,
            capabilityProfile: executionContext.capabilityProfile,
          },
        });
        rollbackId = rollback.rollbackId || rollback.id;
        executionContext.rollbackId = rollbackId;
      }

      // 更新运行统计
      workflow.lastRunAt = Date.now();
      workflow.runCount = (workflow.runCount || 0) + 1;
      workflow.updatedAt = Date.now();
      workflow.lastSnapshotId = snapshotId;
      workflow.lastRollbackId = rollbackId;
      await globalThis.MemoryDB.dbPut('workflows', workflow);

      // 消费预申请的取消令牌（runId 或 workflowId 维度）
      const runId = executionContext.runId;
      const preCancelledByRun = runId && this._pendingCancellations.has(runId);
      const preCancelledByWorkflow = this._pendingCancellations.has(workflowId);
      if (preCancelledByRun) this._pendingCancellations.delete(runId);
      if (preCancelledByWorkflow) this._pendingCancellations.delete(workflowId);
      if (preCancelledByRun || preCancelledByWorkflow) {
        if (globalThis.MemoryDB?.appendRollbackJournal) {
          await globalThis.MemoryDB.appendRollbackJournal({
            rollbackId: rollbackId || null,
            snapshotId: snapshotId || null,
            workflowId,
            eventType: 'workflow_cancelled_before_start',
            status: 'cancelled',
            details: {
              workflowName: workflow.name,
              reason: '预申请的取消令牌已消费',
            },
          });
        }
        await saveWorkflowRunRecord({
          runId,
          workflowId,
          workflowName: workflow.name,
          scheduleId: executionContext.scheduleId,
          status: 'cancelled',
          success: false,
          startedAt,
          finishedAt: Date.now(),
          capabilityProfile: executionContext.capabilityProfile,
          snapshotId,
          rollbackId,
          message: '工作流在启动前已被取消',
          errorCode: 'WORKFLOW_CANCELLED',
          resultSummary: { cancelled: true },
        });
        return workflowFail('WORKFLOW_CANCELLED', '工作流在启动前已被取消', {
          runId,
          workflowId,
          cancelled: true,
        });
      }

      if (globalThis.MemoryDB?.appendRollbackJournal) {
        await globalThis.MemoryDB.appendRollbackJournal({
          rollbackId: rollbackId || null,
          snapshotId: snapshotId || null,
          workflowId,
          eventType: 'workflow_started',
          status: 'running',
          details: {
            workflowName: workflow.name,
            stepCount: steps.length,
          },
        });
      }

      // 提交到 TaskQueue 执行
      const taskId = `wf_run_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

      // 登记活跃 run，供 cancelRun / listActiveRuns 使用
      const runRecord = {
        runId: runId || taskId,
        workflowId,
        taskId,
        startedAt: Date.now(),
        status: 'running',
        cancellationRequested: false,
      };
      this._activeRuns.set(runRecord.runId, runRecord);

      let normalizedResult;
      try {
        const result = await globalThis.TaskQueue.execute(taskId, steps, {
          executionContext,
          capabilityProfile: executionContext.capabilityProfile,
          workflowId,
          scheduleId: executionContext.scheduleId,
          memoryScope: executionContext.memoryScope,
          isolated: executionContext.isolated !== false,
          snapshotId,
          rollbackId,
        });
        normalizedResult = workflowEnsureResult(result, 'WORKFLOW_REPLAY_EMPTY_RESULT', '重放工作流未返回结果');
      } catch (err) {
        normalizedResult = workflowFail('WORKFLOW_REPLAY_FAILED', `重放工作流失败: ${err.message}`);
      } finally {
        runRecord.status = normalizedResult?.success ? 'completed' : 'failed';
        this._activeRuns.delete(runRecord.runId);
      }
      const finishedAt = Date.now();
      await saveWorkflowRunRecord({
        runId,
        workflowId,
        workflowName: workflow.name,
        taskId,
        scheduleId: executionContext.scheduleId,
        status: normalizedResult.success ? 'completed' : (normalizedResult.cancelled === true || normalizedResult.error?.code === 'WORKFLOW_CANCELLED' ? 'cancelled' : 'failed'),
        success: normalizedResult.success === true,
        startedAt,
        finishedAt,
        capabilityProfile: executionContext.capabilityProfile,
        snapshotId,
        rollbackId,
        message: normalizedResult.message || null,
        errorCode: normalizedResult.error?.code || null,
        failedStep: normalizedResult.failedStep || null,
        resultSummary: summarizeWorkflowResult(normalizedResult),
      });

      if (globalThis.MemoryDB?.appendRollbackJournal) {
        await globalThis.MemoryDB.appendRollbackJournal({
          rollbackId: rollbackId || null,
          snapshotId: snapshotId || null,
          workflowId,
          taskId,
          eventType: normalizedResult.success ? 'workflow_completed' : 'workflow_failed',
          status: normalizedResult.success ? 'completed' : 'failed',
          details: {
            workflowName: workflow.name,
            failedStep: normalizedResult.failedStep || null,
          },
        });
      }

      return normalizedResult;
    } catch (err) {
      workflowLogger.error('重放工作流失败', err);
      return workflowFail('WORKFLOW_REPLAY_FAILED', `重放工作流失败: ${err.message}`);
    }
  },

  /**
   * 列出所有工作流
   * @returns {Promise<Array>}
   */
  async listWorkflows() {
    try {
      const all = await globalThis.MemoryDB.dbGetAll('workflows');
      return (all || []).map(w => ({
        id: w.id,
        name: w.name,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
        stepCount: (w.steps || []).length,
        steps: (w.steps || []).slice(0, 12).map((step, index) => ({
          index,
          action: step.action || '',
          description: step.description || '',
          expectedOutcome: step.expectedOutcome || '',
        })),
        parameters: w.parameters || [],
        runCount: w.runCount || 0,
        lastRunAt: w.lastRunAt,
        capabilityProfile: w.capabilityProfile || null,
        lastSnapshotId: w.lastSnapshotId || null,
        lastRollbackId: w.lastRollbackId || null,
      }));
    } catch (err) {
      workflowLogger.error('列出工作流失败', err);
      return [];
    }
  },

  async listWorkflowRuns({ workflowId = null, limit = 20, offset = 0 } = {}) {
    try {
      const memoryDB = globalThis.MemoryDB;
      const safeLimit = Math.max(0, Number(limit) || 20);
      const safeOffset = Math.max(0, Number(offset) || 0);
      const scanLimit = workflowId ? Math.max(safeLimit + safeOffset, 100) : safeLimit + safeOffset;
      const runs = memoryDB?.listRecentRecords
        ? await memoryDB.listRecentRecords('workflow_runs', { limit: scanLimit, timestampField: 'createdAt', indexName: 'createdAt' })
        : await memoryDB.dbGetAll('workflow_runs');
      return (runs || [])
        .filter((run) => !workflowId || run.workflowId === workflowId)
        .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
        .slice(safeOffset, safeOffset + safeLimit);
    } catch (err) {
      workflowLogger.error('列出工作流运行记录失败', err);
      return [];
    }
  },

  async getWorkflowRunDetail(runRecordId) {
    try {
      if (!runRecordId) return null;
      return await globalThis.MemoryDB.dbGet('workflow_runs', runRecordId) || null;
    } catch (err) {
      workflowLogger.error('获取工作流运行详情失败', err);
      return null;
    }
  },

  /**
   * 删除工作流
   * @param {string} workflowId
   * @returns {Promise<{ success: boolean, message?: string }>}
   */
  async deleteWorkflow(workflowId) {
    try {
      await globalThis.MemoryDB.dbDelete('workflows', workflowId);
      return workflowOk(null);
    } catch (err) {
      workflowLogger.error('删除工作流失败', err);
      return workflowFail('WORKFLOW_DELETE_FAILED', `删除工作流失败: ${err.message}`);
    }
  },

  /**
   * 替换步骤中的 {{placeholder}} 参数
   * @param {Array} steps
   * @param {object} paramValues - { placeholder: value }
   * @returns {Array} 替换后的步骤
   */
  _replaceParams(steps, paramValues) {
    const json = JSON.stringify(steps);
    let replaced = json;
    for (const [key, value] of Object.entries(paramValues)) {
      // 替换 {{key}} 格式的占位符
      const placeholder = `{{${key}}}`;
      replaced = replaced.split(placeholder).join(String(value));
    }
    return JSON.parse(replaced);
  },

  /**
   * 调度工作流定时执行
   * @param {string} workflowId
   * @param {{ delayMinutes?: number, repeatMinutes?: number }} options
   * @returns {Promise<{ success: boolean, message?: string }>}
   */
  async scheduleWorkflow(workflowId, { delayMinutes, repeatMinutes, executionContext = {}, capabilityProfile = null, memoryScope = null } = {}) {
    try {
      const workflow = await globalThis.MemoryDB.dbGet('workflows', workflowId);
      if (!workflow) {
        return workflowFail('WORKFLOW_NOT_FOUND', `工作流不存在: ${workflowId}`);
      }

      const alarmName = `wf_schedule_${workflowId}`;
      const alarmInfo = {};
      if (delayMinutes) alarmInfo.delayInMinutes = delayMinutes;
      if (repeatMinutes) alarmInfo.periodInMinutes = repeatMinutes;
      if (!alarmInfo.delayInMinutes && !alarmInfo.periodInMinutes) {
        alarmInfo.delayInMinutes = 1; // 默认 1 分钟后执行
      }

      await chrome.alarms.create(alarmName, alarmInfo);

      // 保存调度记录到 chrome.storage.local
      const result = await chrome.storage.local.get('workflow_schedules');
      const schedules = result.workflow_schedules || {};
      schedules[workflowId] = {
        workflowId,
        alarmName,
        repeatMinutes: repeatMinutes || null,
        createdAt: Date.now(),
        capabilityProfile: normalizeScheduledCapabilityProfile(capabilityProfile || executionContext.capabilityProfile || workflow.capabilityProfile),
        memoryScope: memoryScope || workflow.memoryScope || executionContext.memoryScope || null,
      };
      await chrome.storage.local.set({ workflow_schedules: schedules });

      return workflowOk(null);
    } catch (err) {
      workflowLogger.error('调度工作流失败', err);
      return workflowFail('WORKFLOW_SCHEDULE_FAILED', `调度工作流失败: ${err.message}`);
    }
  },

  /**
   * 取消工作流调度
   * @param {string} workflowId
   * @returns {Promise<{ success: boolean, message?: string }>}
   */
  async cancelSchedule(workflowId) {
    try {
      const alarmName = `wf_schedule_${workflowId}`;
      await chrome.alarms.clear(alarmName);

      const result = await chrome.storage.local.get('workflow_schedules');
      const schedules = result.workflow_schedules || {};
      delete schedules[workflowId];
      await chrome.storage.local.set({ workflow_schedules: schedules });

      return workflowOk(null);
    } catch (err) {
      workflowLogger.error('取消调度失败', err);
      return workflowFail('WORKFLOW_CANCEL_SCHEDULE_FAILED', `取消调度失败: ${err.message}`);
    }
  },

  /**
   * 列出所有活跃调度
   * @returns {Promise<Array>}
   */
  async listSchedules() {
    try {
      const result = await chrome.storage.local.get('workflow_schedules');
      const schedules = result.workflow_schedules || {};
      const alarms = await chrome.alarms.getAll();

      return Object.values(schedules).map(s => {
        const alarm = alarms.find(a => a.name === s.alarmName);
        return {
          workflowId: s.workflowId,
          alarmName: s.alarmName,
          repeatMinutes: s.repeatMinutes,
          createdAt: s.createdAt,
          nextFireTime: alarm ? alarm.scheduledTime : null
        };
      });
    } catch (err) {
      workflowLogger.error('列出调度失败', err);
      return [];
    }
  },

  /**
   * 处理 alarm 触发事件
   * @param {string} alarmName
   */
  async onAlarmFired(alarmName) {
    if (!alarmName.startsWith('wf_schedule_')) return;

    try {
      const result = await chrome.storage.local.get('workflow_schedules');
      const schedules = result.workflow_schedules || {};
      const schedule = Object.values(schedules).find(s => s.alarmName === alarmName);
      if (!schedule) return;

      let workflowName = schedule.workflowId;
      try {
        const wf = await globalThis.MemoryDB?.dbGet?.('workflows', schedule.workflowId);
        if (wf && wf.name) workflowName = wf.name;
      } catch {}

      let runResult;
      try {
        runResult = await this.replayWorkflow(schedule.workflowId, undefined, {
          scheduleId: alarmName,
          capabilityProfile: normalizeScheduledCapabilityProfile(schedule.capabilityProfile),
          memoryScope: schedule.memoryScope || null,
          executionContext: {
            surface: 'background',
            source: 'WorkflowEngine.onAlarmFired',
            userInitiated: false,
            capabilityProfile: normalizeScheduledCapabilityProfile(schedule.capabilityProfile),
            memoryScope: schedule.memoryScope || null,
            isolated: true,
          },
        });
      } catch (err) {
        runResult = { success: false, message: err?.message || '未知异常' };
      }

      // 结果通知（浏览器通知 API 失败不阻塞调度）
      try {
        if (chrome?.notifications?.create && chrome?.runtime?.getURL) {
          const isSuccess = runResult && runResult.success === true;
          const isCancelled = runResult && (runResult.cancelled === true || runResult.error?.code === 'WORKFLOW_CANCELLED');
          const icon = chrome.runtime.getURL('icons/icon128.png');
          const title = isCancelled
            ? `⏹ 工作流已取消：${workflowName}`
            : (isSuccess ? `✅ 工作流完成：${workflowName}` : `❌ 工作流失败：${workflowName}`);
          const message = runResult?.message
            || (isSuccess ? '所有步骤执行成功' : (isCancelled ? '调度执行前被取消' : '执行过程中发生错误'));
          chrome.notifications.create({
            type: 'basic',
            iconUrl: icon,
            title,
            message: String(message).slice(0, 200),
          });
        }
      } catch (notifyErr) {
        workflowLogger.warn('调度结果通知失败', notifyErr);
      }

      // 审计日志（含 SecurityPolicy 脱敏）
      try {
        globalThis.RuntimeCore?.SecurityPolicy?.recordSecurityEvent?.({
          type: 'workflow_schedule_result',
          source: 'WorkflowEngine.onAlarmFired',
          surface: 'background',
          profile: schedule.capabilityProfile || 'scheduled',
          decision: runResult?.success ? 'allow' : 'deny',
          details: {
            workflowId: schedule.workflowId,
            workflowName,
            success: runResult?.success === true,
            message: runResult?.message || null,
            code: runResult?.error?.code || null,
          },
        });
      } catch {}
    } catch (err) {
      workflowLogger.error('工作流调度执行失败', err);
    }
  }
};

if (globalThis.RuntimeCore?.registerModule) {
  globalThis.RuntimeCore.registerModule('WorkflowEngine', WorkflowEngine, { globalName: 'WorkflowEngine' });
} else {
  globalThis.WorkflowEngine = WorkflowEngine;
}
