/**
 * Task Queue — 多步骤任务执行队列
 * 管理任务的顺序执行、重试、状态持久化和 Service Worker 保活
 */

const taskQueueLogger = globalThis.RuntimeCore?.createLogger('TaskQueue') || {
  debug: (...args) => console.debug(...args),
  info: (...args) => console.info(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args)
};

function taskQueueOk(data, extra = {}) {
  return globalThis.RuntimeCore ? globalThis.RuntimeCore.ok(data, extra) : { success: true, data, ...extra };
}

function taskQueueFail(code, message, extra = {}) {
  return globalThis.RuntimeCore
    ? globalThis.RuntimeCore.fail(code, message, extra)
    : { success: false, error: { code, message, details: extra.details, retryable: extra.retryable === true }, message, ...extra };
}

function taskQueueClone(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function normalizeExecuteOptions(onProgressOrOptions, maybeOptions) {
  const normalized = {
    onProgress: null,
    options: {},
  };

  if (typeof onProgressOrOptions === 'function') {
    normalized.onProgress = onProgressOrOptions;
    if (maybeOptions && typeof maybeOptions === 'object') {
      normalized.options = { ...maybeOptions };
    }
    return normalized;
  }

  if (onProgressOrOptions && typeof onProgressOrOptions === 'object') {
    normalized.options = { ...onProgressOrOptions };
    if (typeof onProgressOrOptions.onProgress === 'function') {
      normalized.onProgress = onProgressOrOptions.onProgress;
    }
  }

  if (!normalized.onProgress && maybeOptions && typeof maybeOptions === 'function') {
    normalized.onProgress = maybeOptions;
  }

  return normalized;
}

function createTaskExecutionContext(executionContext = {}, extra = {}) {
  if (globalThis.RuntimeCore?.createExecutionContext) {
    return globalThis.RuntimeCore.createExecutionContext({
      surface: executionContext.surface || extra.surface || 'task-queue',
      source: executionContext.source || extra.source || 'TaskQueue',
      sessionId: executionContext.sessionId,
      conversationId: executionContext.conversationId,
      requestId: executionContext.requestId,
      taskId: executionContext.taskId || extra.taskId,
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
      args: extra.args,
    });
  }

  return {
    surface: executionContext.surface || extra.surface || 'task-queue',
    source: executionContext.source || extra.source || 'TaskQueue',
    sessionId: executionContext.sessionId || null,
    conversationId: executionContext.conversationId || null,
    requestId: executionContext.requestId || null,
    taskId: executionContext.taskId || extra.taskId || null,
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

const TaskQueue = {
  _activeTasks: new Map(),       // taskId -> TaskExecution
  _progressCallbacks: new Map(), // taskId -> onProgress callback
  _cancelledTasks: new Set(),    // taskId set for cancellation

  /**
   * 顺序执行任务步骤
   * 每步调用 AgentSystem.executeStep + AgentSystem.validate
   * 失败重试最多 3 次
   * @param {string} taskId
   * @param {TaskStep[]} steps
   * @param {function} [onProgress] - 进度回调 (taskExecution) => void
   * @returns {Promise<{ success: boolean, results: any[], failedStep?: object }>}
   */
  async execute(taskId, steps, onProgressOrOptions, maybeOptions) {
    const { onProgress, options } = normalizeExecuteOptions(onProgressOrOptions, maybeOptions);
    const baseExecutionContext = createTaskExecutionContext(options.executionContext || {}, {
      taskId,
      workflowId: options.workflowId,
      scheduleId: options.scheduleId,
      runId: options.runId || `taskrun_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      snapshotId: options.snapshotId,
      rollbackId: options.rollbackId,
      capabilityProfile: options.capabilityProfile || (options.executionContext?.capabilityProfile) || (((options.executionContext?.userInitiated === false) || options.scheduleId) ? 'scheduled' : 'workflow'),
      memoryScope: options.memoryScope || options.executionContext?.memoryScope,
      isolated: options.isolated !== false,
      metadata: options.metadata,
    });
    const execution = {
      taskId,
      steps: steps.map(s => ({
        id: s.id || `step_${Math.random().toString(36).slice(2, 8)}`,
        description: s.description || '',
        expectedOutcome: s.expectedOutcome || '',
        action: s.action || '',
        params: taskQueueClone(s.params || {}),
        status: 'pending',
        retryCount: 0,
        result: null,
        executionContext: null,
      })),
      currentStepIndex: 0,
      status: 'running',
      results: [],
      startedAt: Date.now(),
      updatedAt: Date.now(),
      executionContext: baseExecutionContext,
      capabilityProfile: baseExecutionContext.capabilityProfile || null,
      workflowId: baseExecutionContext.workflowId || null,
      scheduleId: baseExecutionContext.scheduleId || null,
      snapshotId: baseExecutionContext.snapshotId || null,
      rollbackId: baseExecutionContext.rollbackId || null,
    };

    this._activeTasks.set(taskId, execution);
    if (onProgress) {
      this._progressCallbacks.set(taskId, onProgress);
    }

    // 启动 Keep-Alive
    KeepAliveManager.start();

    try {
      await this._initializeExecutionArtifacts(execution, options);
      await this.persistState();

      for (let i = 0; i < execution.steps.length; i++) {
        // 检查是否已取消
        if (this._cancelledTasks.has(taskId)) {
          execution.status = 'failed';
          execution.updatedAt = Date.now();
          // 将剩余步骤标记为 skipped
          for (let j = i; j < execution.steps.length; j++) {
            execution.steps[j].status = 'skipped';
          }
          this._cancelledTasks.delete(taskId);
          await this._appendJournal(execution, 'task_cancelled', 'failed', { stepIndex: i, reason: '任务已取消' });
          await this.persistState();
          this._notifyProgress(taskId);
          this._cleanup(taskId);
          return taskQueueFail('TASK_CANCELLED', '任务已取消', { results: execution.results, failedStep: { index: i, reason: '任务已取消' } });
        }

        execution.currentStepIndex = i;
        const step = execution.steps[i];
        step.status = 'running';
        step.executionContext = createTaskExecutionContext(execution.executionContext || {}, {
          taskId: execution.taskId,
          workflowId: execution.workflowId,
          scheduleId: execution.scheduleId,
          runId: execution.executionContext?.runId,
          snapshotId: execution.snapshotId,
          rollbackId: execution.rollbackId,
          capabilityProfile: execution.capabilityProfile,
          memoryScope: execution.executionContext?.memoryScope,
          isolated: execution.executionContext?.isolated !== false,
          source: 'TaskQueue.executeStep',
          metadata: {
            ...(execution.executionContext?.metadata || {}),
            stepId: step.id,
            stepIndex: i,
          },
          args: step.params || {},
        });
        execution.updatedAt = Date.now();
        await this._appendJournal(execution, 'step_started', 'running', { stepId: step.id, stepIndex: i, description: step.description });
        await this.persistState();
        this._notifyProgress(taskId);

        let stepSuccess = false;
        const maxRetries = 3;

        while (step.retryCount <= maxRetries && !stepSuccess) {
          try {
            // 构建上下文：前一步的结果
            const context = i > 0 ? { previousResult: execution.results[i - 1] } : {};
            context.executionContext = step.executionContext;
            context.capabilityProfile = execution.capabilityProfile;
            context.snapshotId = execution.snapshotId;
            context.rollbackId = execution.rollbackId;
            context.taskId = execution.taskId;
            context.workflowId = execution.workflowId;

            // 调用 Navigator 执行步骤
            const agentSystem = globalThis.AgentSystem;
            const execResult = await agentSystem.executeStep(step, context);

            // 调用 Validator 验证结果
            const validation = await agentSystem.validate(step, execResult.result);

            if (validation.valid) {
              step.status = 'success';
              step.result = execResult.result;
              execution.results.push(execResult.result);
              stepSuccess = true;
              await this._appendJournal(execution, 'step_completed', 'success', {
                stepId: step.id,
                stepIndex: i,
                description: step.description,
              });
            } else {
              step.retryCount++;
              if (step.retryCount > maxRetries) {
                step.status = 'failed';
                step.result = { error: validation.reason };
                execution.results.push(null);
                await this._appendJournal(execution, 'step_failed', 'failed', {
                  stepId: step.id,
                  stepIndex: i,
                  description: step.description,
                  reason: validation.reason,
                });
              }
            }
          } catch (err) {
            step.retryCount++;
            if (step.retryCount > maxRetries) {
              step.status = 'failed';
              step.result = { error: err.message };
              execution.results.push(null);
              await this._appendJournal(execution, 'step_failed', 'failed', {
                stepId: step.id,
                stepIndex: i,
                description: step.description,
                reason: err.message,
              });
            }
          }

          execution.updatedAt = Date.now();
          await this.persistState();
          this._notifyProgress(taskId);
        }

        if (step.status === 'failed') {
          execution.status = 'failed';
          execution.updatedAt = Date.now();
          // 将剩余步骤标记为 skipped
          for (let j = i + 1; j < execution.steps.length; j++) {
            execution.steps[j].status = 'skipped';
          }
          await this._appendJournal(execution, 'task_failed', 'failed', {
            failedStepIndex: i,
            failedStepId: step.id,
            reason: step.result?.error || '步骤执行失败',
          });
          await this.persistState();
          this._notifyProgress(taskId);
          this._cleanup(taskId);
          return taskQueueFail('TASK_STEP_FAILED', '任务步骤执行失败', {
            results: execution.results,
            failedStep: { index: i, step: step.description, reason: step.result?.error || '步骤执行失败' }
          });
        }
      }

      execution.status = 'completed';
      execution.updatedAt = Date.now();
      await this._appendJournal(execution, 'task_completed', 'completed', { totalSteps: execution.steps.length });
      await this.persistState();
      this._notifyProgress(taskId);
      this._cleanup(taskId);
      return taskQueueOk(execution.results, { results: execution.results });
    } catch (err) {
      execution.status = 'failed';
      execution.updatedAt = Date.now();
      await this._appendJournal(execution, 'task_error', 'failed', { reason: err.message });
      await this.persistState();
      this._cleanup(taskId);
      taskQueueLogger.error('任务执行异常', err);
      return taskQueueFail('TASK_EXECUTION_ERROR', `任务执行失败: ${err.message}`, { results: execution.results, failedStep: { index: execution.currentStepIndex, reason: err.message } });
    }
  },

  async _initializeExecutionArtifacts(execution, options = {}) {
    if (!globalThis.MemoryDB) return;

    if (!execution.snapshotId && typeof globalThis.MemoryDB.saveSnapshot === 'function') {
      const snapshot = await globalThis.MemoryDB.saveSnapshot({
        type: 'execution',
        taskId: execution.taskId,
        workflowId: execution.workflowId,
        executionContext: execution.executionContext,
        scope: execution.executionContext?.memoryScope || null,
        state: {
          steps: taskQueueClone(execution.steps),
          currentStepIndex: execution.currentStepIndex,
          results: taskQueueClone(execution.results),
        },
        metadata: {
          source: 'TaskQueue.execute',
          capabilityProfile: execution.capabilityProfile,
          isolated: execution.executionContext?.isolated === true,
          ...taskQueueClone(options.metadata || {}),
        },
      });
      execution.snapshotId = snapshot.id;
      execution.executionContext.snapshotId = snapshot.id;
    }

    if (!execution.rollbackId && typeof globalThis.MemoryDB.createRollbackPoint === 'function') {
      const rollback = await globalThis.MemoryDB.createRollbackPoint({
        taskId: execution.taskId,
        workflowId: execution.workflowId,
        executionContext: execution.executionContext,
        scope: execution.executionContext?.memoryScope || null,
        state: {
          steps: taskQueueClone(execution.steps),
          currentStepIndex: execution.currentStepIndex,
          results: taskQueueClone(execution.results),
        },
        metadata: {
          source: 'TaskQueue.execute',
          capabilityProfile: execution.capabilityProfile,
        },
      });
      execution.rollbackId = rollback.rollbackId || rollback.id;
      execution.executionContext.rollbackId = execution.rollbackId;
    }

    await this._appendJournal(execution, 'task_started', 'running', { stepCount: execution.steps.length });
  },

  async _appendJournal(execution, eventType, status, details = {}) {
    if (!globalThis.MemoryDB?.appendRollbackJournal) return;
    try {
      await globalThis.MemoryDB.appendRollbackJournal({
        rollbackId: execution.rollbackId || null,
        snapshotId: execution.snapshotId || null,
        taskId: execution.taskId,
        workflowId: execution.workflowId || null,
        eventType,
        status,
        details,
      });
    } catch (err) {
      taskQueueLogger.warn('写入回滚日志失败', err);
    }
  },

  /**
   * 持久化所有活跃任务状态到 chrome.storage.local
   */
  async persistState() {
    try {
      const tasks = {};
      for (const [taskId, execution] of this._activeTasks) {
        tasks[taskId] = {
          taskId: execution.taskId,
          steps: execution.steps,
          currentStepIndex: execution.currentStepIndex,
          status: execution.status,
          results: execution.results,
          startedAt: execution.startedAt,
          updatedAt: execution.updatedAt,
          executionContext: execution.executionContext || null,
          capabilityProfile: execution.capabilityProfile || null,
          workflowId: execution.workflowId || null,
          scheduleId: execution.scheduleId || null,
          snapshotId: execution.snapshotId || null,
          rollbackId: execution.rollbackId || null,
        };
      }
      await chrome.storage.local.set({ task_queue_state: tasks });
    } catch (err) {
      taskQueueLogger.error('持久化任务状态失败', err);
    }
  },

  /**
   * 从 chrome.storage.local 恢复任务状态
   * @returns {Promise<TaskExecution[]>}
   */
  async restoreState() {
    try {
      const result = await chrome.storage.local.get('task_queue_state');
      const tasks = result.task_queue_state;
      if (!tasks || typeof tasks !== 'object') return [];

      const restored = [];
      for (const [taskId, execution] of Object.entries(tasks)) {
        if (execution && typeof execution === 'object' && execution.taskId) {
          this._activeTasks.set(taskId, execution);
          restored.push(execution);
        }
      }
      return restored;
    } catch (err) {
      taskQueueLogger.error('恢复任务状态失败', err);
      return [];
    }
  },

  /**
   * 取消正在运行的任务
   * @param {string} taskId
   */
  async cancel(taskId) {
    const execution = this._activeTasks.get(taskId);
    if (execution && execution.status === 'running') {
      this._cancelledTasks.add(taskId);
    }
  },

  /**
   * 把 restoreState 拉回的 running 任务标记为 interrupted。
   * 用于 Service Worker 重启后，避免静默把中断任务当成失败或自动重放危险动作。
   * 会写入 rollback journal（若 MemoryDB 可用）并持久化新状态。
   * @returns {Promise<TaskExecution[]>}
   */
  async markRestoredTasksInterrupted() {
    const interrupted = [];
    for (const execution of this._activeTasks.values()) {
      if (execution.status !== 'running') continue;
      execution.status = 'interrupted';
      execution.updatedAt = Date.now();
      for (const step of execution.steps || []) {
        if (step.status === 'running') {
          step.status = 'interrupted';
        }
      }
      interrupted.push(execution);
      await this._appendJournal(execution, 'task_interrupted', 'interrupted', {
        reason: 'service_worker_restart',
        currentStepIndex: execution.currentStepIndex,
      });
    }
    if (interrupted.length > 0) {
      await this.persistState();
    }
    return interrupted;
  },

  /**
   * 获取任务状态
   * @param {string} taskId
   * @returns {{ currentStep: number, totalSteps: number, status: string, results: any[] } | null}
   */
  getStatus(taskId) {
    const execution = this._activeTasks.get(taskId);
    if (!execution) return null;
    return {
      currentStep: execution.currentStepIndex,
      totalSteps: execution.steps.length,
      status: execution.status,
      results: execution.results,
      capabilityProfile: execution.capabilityProfile || null,
      workflowId: execution.workflowId || null,
      snapshotId: execution.snapshotId || null,
      rollbackId: execution.rollbackId || null,
    };
  },

  /**
   * 通知进度回调
   */
  _notifyProgress(taskId) {
    const cb = this._progressCallbacks.get(taskId);
    if (cb) {
      const execution = this._activeTasks.get(taskId);
      if (execution) {
        try { cb(execution); } catch (e) { taskQueueLogger.warn('进度回调执行失败', e); }
      }
    }
  },

  /**
   * 清理完成/失败的任务资源
   */
  _cleanup(taskId) {
    this._progressCallbacks.delete(taskId);
    this._cancelledTasks.delete(taskId);
    // 如果没有更多运行中的任务，停止 Keep-Alive
    let hasRunning = false;
    for (const exec of this._activeTasks.values()) {
      if (exec.status === 'running') { hasRunning = true; break; }
    }
    if (!hasRunning) {
      KeepAliveManager.stop();
    }
  }
};


/**
 * Keep-Alive Manager — Service Worker 保活管理器
 * 通过定期 chrome.runtime ping 防止 Service Worker 空闲终止
 */
const KeepAliveManager = {
  _interval: null,
  _alarmName: '__keep_alive__',

  /**
   * 启动保活机制
   * 同时使用 setInterval（快速 ping）和 chrome.alarms（可靠兜底）
   * chrome.alarms 能在 Service Worker 被杀后重新唤醒它
   */
  start() {
    if (this._interval) return;
    // 快速 ping：每 20 秒通过 runtime API 保持活跃
    this._interval = setInterval(() => {
      try { chrome.runtime.getPlatformInfo(() => {}); } catch (e) { /* ignore */ }
    }, 20000);
    // 可靠兜底：chrome.alarms 每 0.5 分钟触发一次（最小间隔）
    // 即使 SW 被杀，alarm 也能重新唤醒它
    try {
      chrome.alarms.create(this._alarmName, { periodInMinutes: 0.5 });
    } catch (e) { /* ignore */ }
  },

  /**
   * 停止保活
   */
  stop() {
    if (this._interval) {
      clearInterval(this._interval);
      this._interval = null;
    }
    try { chrome.alarms.clear(this._alarmName); } catch (e) { /* ignore */ }
  },

  /**
   * 查询是否活跃
   * @returns {boolean}
   */
  isActive() {
    return this._interval !== null;
  }
};

if (globalThis.RuntimeCore?.registerModule) {
  globalThis.RuntimeCore.registerModule('TaskQueue', TaskQueue, { globalName: 'TaskQueue' });
  globalThis.RuntimeCore.registerModule('KeepAliveManager', KeepAliveManager, { globalName: 'KeepAliveManager' });
} else {
  globalThis.TaskQueue = TaskQueue;
  globalThis.KeepAliveManager = KeepAliveManager;
}
