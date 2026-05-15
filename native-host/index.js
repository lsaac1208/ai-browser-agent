#!/usr/bin/env node
/**
 * AI Browser Agent Native Host
 * 
 * 通过 Native Messaging 协议与 Chrome 扩展通信，
 * 提供本地终端执行和 SSH 远程连接能力。
 */

import { LocalShell } from './lib/local-shell.js';
import { SSHClient } from './lib/ssh-client.js';
import { Security } from './lib/security.js';
import { fileURLToPath } from 'url';

const localShell = new LocalShell();
const sshClient = new SSHClient();
const security = new Security();
const entryFile = process.argv[1];
const moduleFile = fileURLToPath(import.meta.url);

// Native Messaging 协议：读取消息
// 模块级持久缓冲区，保留上一次调用中消息边界之后的残留字节，避免多条消息粘包时丢失数据。
let pendingStdinBuffer = Buffer.alloc(0);

function tryExtractMessage() {
  if (pendingStdinBuffer.length < 4) return null;
  const messageLength = pendingStdinBuffer.readUInt32LE(0);
  if (pendingStdinBuffer.length < 4 + messageLength) return null;
  const messageBuffer = pendingStdinBuffer.slice(4, 4 + messageLength);
  pendingStdinBuffer = pendingStdinBuffer.slice(4 + messageLength);
  try {
    return JSON.parse(messageBuffer.toString('utf8'));
  } catch (e) {
    throw new Error('Invalid JSON message');
  }
}

function readMessage() {
  return new Promise((resolve, reject) => {
    // 如果上一条消息之后仍有完整帧缓存在 pendingStdinBuffer 中，立即返回。
    try {
      const queued = tryExtractMessage();
      if (queued) {
        resolve({ message: queued });
        return;
      }
    } catch (err) {
      reject(err);
      return;
    }

    const onData = (chunk) => {
      pendingStdinBuffer = Buffer.concat([pendingStdinBuffer, chunk]);
      let extracted;
      try {
        extracted = tryExtractMessage();
      } catch (err) {
        cleanup();
        reject(err);
        return;
      }
      if (extracted) {
        cleanup();
        resolve({ message: extracted });
      }
    };

    const onEnd = () => {
      cleanup();
      resolve(null);
    };

    const onError = (err) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
    };

    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
  });
}

// Native Messaging 协议：发送消息
function sendMessage(message) {
  const json = JSON.stringify(message);
  const buffer = Buffer.from(json, 'utf8');
  const lengthBuffer = Buffer.alloc(4);
  lengthBuffer.writeUInt32LE(buffer.length, 0);
  
  process.stdout.write(lengthBuffer);
  process.stdout.write(buffer);
}

// 处理消息
async function handleMessage(msg) {
  const { type, ...params } = msg;
  
  try {
    switch (type) {
      case 'ping':
        return { success: true, message: 'pong', version: '1.0.0' };
        
      case 'exec':
        // 安全检查
        const cwdCheck = security.validateWorkingDirectory(params.cwd);
        if (!cwdCheck.valid) {
          const invalidCwdResult = { success: false, message: cwdCheck.reason, code: cwdCheck.code, severity: 'medium' };
          security.logSecurityEvent('exec_validation_failed', invalidCwdResult, { cwd: params.cwd });
          return invalidCwdResult;
        }
        if (params.approved !== true) {
          const approvalRequiredResult = {
            success: false,
            message: 'Local command requires confirmation',
            requireConfirm: true,
            code: 'COMMAND_CONFIRMATION_REQUIRED',
            severity: 'high'
          };
          security.logSecurityEvent('exec_confirmation_required', approvalRequiredResult, { command: params.command, cwd: params.cwd });
          return approvalRequiredResult;
        }
        const securityCheck = security.checkCommand(params.command);
        if (!securityCheck.allowed) {
          const blockedResult = {
            success: false,
            message: securityCheck.reason,
            blocked: true,
            code: 'COMMAND_BLOCKED',
            severity: securityCheck.severity || 'high'
          };
          security.logSecurityEvent('exec_blocked', blockedResult, { command: params.command, cwd: params.cwd });
          return blockedResult;
        }
        const result = await localShell.execute(
          params.command,
          params.cwd,
          params.timeout
        );
        security.logCommand(params.command, result, { action: 'exec', cwd: params.cwd, approved: params.approved === true });
        return result;
        
      case 'shell_start':
        const shellCwdCheck = security.validateWorkingDirectory(params.cwd);
        if (!shellCwdCheck.valid) {
          const invalidShellCwdResult = { success: false, message: shellCwdCheck.reason, code: shellCwdCheck.code, severity: 'medium' };
          security.logSecurityEvent('shell_start_validation_failed', invalidShellCwdResult, { cwd: params.cwd });
          return invalidShellCwdResult;
        }
        if (params.approved !== true) {
          const shellApprovalRequiredResult = {
            success: false,
            message: 'Interactive shell requires confirmation',
            requireConfirm: true,
            code: 'SHELL_CONFIRMATION_REQUIRED',
            severity: 'high'
          };
          security.logSecurityEvent('shell_start_confirmation_required', shellApprovalRequiredResult, { cwd: params.cwd });
          return shellApprovalRequiredResult;
        }
        const session = await localShell.startSession(params.cwd);
        security.logSecurityEvent('shell_start', { success: true }, { cwd: params.cwd, sessionId: session.id, approved: true });
        return { success: true, sessionId: session.id };
        
      case 'shell_input':
        await localShell.sendInput(params.sessionId, params.input);
        return { success: true };
        
      case 'shell_end':
        await localShell.endSession(params.sessionId);
        return { success: true };
        
      case 'ssh_connect':
        const sshConfigCheck = security.validateSSHConfig(params);
        if (!sshConfigCheck.valid) {
          const invalidSshConfigResult = { success: false, message: sshConfigCheck.reason, code: sshConfigCheck.code, severity: 'medium' };
          security.logSecurityEvent('ssh_connect_validation_failed', invalidSshConfigResult, { host: params.host, username: params.username, port: params.port });
          return invalidSshConfigResult;
        }
        if (params.approved !== true) {
          const sshConnectApprovalResult = {
            success: false,
            message: 'SSH connection requires confirmation',
            requireConfirm: true,
            code: 'SSH_CONNECT_CONFIRMATION_REQUIRED',
            severity: 'high'
          };
          security.logSecurityEvent('ssh_connect_confirmation_required', sshConnectApprovalResult, { host: params.host, username: params.username, port: params.port });
          return sshConnectApprovalResult;
        }
        const sshSession = await sshClient.connect(params);
        security.logSecurityEvent('ssh_connect', { success: true }, { host: params.host, username: params.username, port: params.port, sessionId: sshSession.id, approved: true });
        return { success: true, sessionId: sshSession.id };
        
      case 'ssh_exec':
        if (params.approved !== true) {
          const sshApprovalResult = {
            success: false,
            message: 'SSH command requires confirmation',
            requireConfirm: true,
            code: 'SSH_COMMAND_CONFIRMATION_REQUIRED',
            severity: 'high'
          };
          security.logSecurityEvent('ssh_exec_confirmation_required', sshApprovalResult, { sessionId: params.sessionId, command: params.command });
          return sshApprovalResult;
        }
        const sshSecurityCheck = security.checkCommand(params.command);
        if (!sshSecurityCheck.allowed) {
          const sshBlockedResult = {
            success: false,
            message: sshSecurityCheck.reason,
            blocked: true,
            code: 'SSH_COMMAND_BLOCKED',
            severity: sshSecurityCheck.severity || 'high'
          };
          security.logSecurityEvent('ssh_exec_blocked', sshBlockedResult, { sessionId: params.sessionId, command: params.command });
          return sshBlockedResult;
        }
        const sshResult = await sshClient.execute(params.sessionId, params.command);
        security.logCommand(params.command, sshResult, { action: 'ssh_exec', sessionId: params.sessionId, approved: params.approved === true });
        return sshResult;
        
      case 'ssh_disconnect':
        await sshClient.disconnect(params.sessionId);
        return { success: true };
        
      case 'ssh_list_sessions':
        return { success: true, sessions: sshClient.listSessions() };
        
      case 'get_shell_output':
        const output = localShell.getOutput(params.sessionId);
        return { success: true, output };
        
      default:
        return { success: false, message: `Unknown message type: ${type}` };
    }
  } catch (error) {
    const errorResult = { success: false, message: error.message, code: 'NATIVE_HOST_ERROR' };
    security.logSecurityEvent('native_host_error', errorResult, { type });
    return errorResult;
  }
}

// 默认 30 分钟无消息则主动退出；AI_BROWSER_AGENT_IDLE_TIMEOUT_MS=0 可禁用。
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

function parseIdleTimeout() {
  const raw = process.env.AI_BROWSER_AGENT_IDLE_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_IDLE_TIMEOUT_MS;
  return parsed;
}

function createIdleWatchdog(timeoutMs, onTimeout) {
  if (!timeoutMs) {
    return { tick() {}, stop() {} };
  }
  let timer = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onTimeout();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  };
  schedule();
  return {
    tick() { schedule(); },
    stop() { if (timer) { clearTimeout(timer); timer = null; } },
  };
}

// 主循环
async function main() {
  process.stdin.resume();

  // 进程退出钩子：净化 SSH session、不让远端服务器留半开 socket。
  // idleTimeout 和 stdin EOF 都会进 graceful 路径；SIGTERM/SIGINT 也会被处理。
  let cleanupRan = false;
  const cleanup = () => {
    if (cleanupRan) return;
    cleanupRan = true;
    try {
      const sessionsBeforeCleanup = sshClient.listSessions().length;
      sshClient.disconnectAll();
      if (sessionsBeforeCleanup > 0) {
        security.logSecurityEvent(
          'native_host_cleanup',
          { success: true },
          { closedSshSessions: sessionsBeforeCleanup },
        );
      }
    } catch {
      // 退出阶段任何抛出都吞掉，避免覆盖原始 exit code
    }
  };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      cleanup();
      process.exit(0);
    });
  }

  const idleTimeoutMs = parseIdleTimeout();
  const watchdog = createIdleWatchdog(idleTimeoutMs, () => {
    security.logSecurityEvent('native_host_idle_timeout', { success: true }, { idleTimeoutMs });
    cleanup();
    process.exit(0);
  });

  while (true) {
    try {
      const data = await readMessage();
      if (!data) break;

      watchdog.tick();
      const response = await handleMessage(data.message);
      sendMessage(response);
      watchdog.tick();
    } catch (error) {
      sendMessage({ success: false, message: error.message });
    }
  }

  watchdog.stop();
  cleanup();
}

if (entryFile === moduleFile) {
  main().catch((err) => {
    sendMessage({ success: false, message: err.message });
    try {
      sshClient.disconnectAll();
    } catch {
      // 退出路径吞掉
    }
    process.exit(1);
  });
}

export { handleMessage, localShell, sshClient, security };
