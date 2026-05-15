/**
 * 本地 Shell 执行模块
 */

import { spawn } from 'child_process';
import { platform } from 'os';
import { Security } from './security.js';

const security = new Security();
const WINDOWS_POWERSHELL = 'powershell.exe';
const WINDOWS_UTF8_INIT = '[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding';

function getDefaultCwd() {
  return process.env.HOME || process.env.USERPROFILE || process.cwd();
}

function normalizeWindowsCommand(command) {
  const trimmed = typeof command === 'string' ? command.trim() : '';
  if (!trimmed) return command;

  if (/^pwd$/i.test(trimmed)) {
    return '(Get-Location).Path';
  }

  const lsMatch = trimmed.match(/^ls(?:\s+-([a-z]+))?$/i);
  if (lsMatch) {
    const flags = (lsMatch[1] || '').toLowerCase();
    if ([...flags].every(flag => flag === 'l' || flag === 'a')) {
      return flags.includes('a') ? 'Get-ChildItem -Force' : 'Get-ChildItem';
    }
  }

  return command;
}

function getExecutionShell(command) {
  if (platform() === 'win32') {
    const normalizedCommand = normalizeWindowsCommand(command);
    return {
      shell: WINDOWS_POWERSHELL,
      shellArgs: [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `${WINDOWS_UTF8_INIT}; ${normalizedCommand}`
      ]
    };
  }

  return {
    shell: '/bin/bash',
    shellArgs: ['-c', command]
  };
}

function getInteractiveShell() {
  if (platform() === 'win32') {
    return {
      shell: WINDOWS_POWERSHELL,
      shellArgs: [
        '-NoLogo',
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-NoExit',
        '-Command',
        WINDOWS_UTF8_INIT
      ],
      env: security.createSafeEnvironment(process.env)
    };
  }

  return {
    shell: '/bin/bash',
    shellArgs: [],
    env: security.createSafeEnvironment(process.env, { TERM: 'xterm-256color' })
  };
}

export class LocalShell {
  constructor() {
    this.sessions = new Map();
    this.sessionOutputs = new Map();
  }

  /**
   * 执行单次命令（非交互式）
   */
  async execute(command, cwd, timeout = 30000) {
    const { shell, shellArgs } = getExecutionShell(command);
    return new Promise((resolve) => {
      const startTime = Date.now();
      const options = {
        cwd: cwd || getDefaultCwd(),
        env: security.createSafeEnvironment(process.env),
        shell: false,
        timeout
      };

      const child = spawn(shell, shellArgs, options);

      let stdout = '';
      let stderr = '';
      let killed = false;

      const timer = setTimeout(() => {
        killed = true;
        child.kill('SIGTERM');
      }, timeout);

      child.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      child.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        const elapsed = Date.now() - startTime;

        resolve({
          success: code === 0,
          stdout: security.sanitizeText(stdout.trim()),
          stderr: security.sanitizeText(stderr.trim()),
          exitCode: code,
          elapsed,
          killed,
          command: security.sanitizeText(command)
        });
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          success: false,
          stdout: '',
          stderr: security.sanitizeText(err.message),
          exitCode: -1,
          command: security.sanitizeText(command)
        });
      });
    });
  }

  /**
   * 启动交互式 Shell 会话
   */
  async startSession(cwd) {
    const id = `shell_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const { shell, shellArgs, env } = getInteractiveShell();

    const child = spawn(shell, shellArgs, {
      cwd: cwd || getDefaultCwd(),
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const session = {
      id,
      child,
      cwd: cwd || getDefaultCwd(),
      startTime: Date.now()
    };

    this.sessions.set(id, session);
    this.sessionOutputs.set(id, []);

    child.stdout.on('data', (data) => {
      const output = this.sessionOutputs.get(id);
      if (output) {
        output.push({ type: 'stdout', data: security.sanitizeText(data.toString()), time: Date.now() });
        if (output.length > 1000) output.shift();
      }
    });

    child.stderr.on('data', (data) => {
      const output = this.sessionOutputs.get(id);
      if (output) {
        output.push({ type: 'stderr', data: security.sanitizeText(data.toString()), time: Date.now() });
        if (output.length > 1000) output.shift();
      }
    });

    child.on('close', () => {
      this.sessions.delete(id);
    });

    return session;
  }

  /**
   * 向会话发送输入
   */
  async sendInput(sessionId, input) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    session.child.stdin.write(input);
  }

  /**
   * 获取会话输出
   */
  getOutput(sessionId, since = 0) {
    const output = this.sessionOutputs.get(sessionId);
    if (!output) return [];
    return since ? output.filter(o => o.time > since) : output;
  }

  /**
   * 结束会话
   */
  async endSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.child.kill('SIGTERM');
      this.sessions.delete(sessionId);
      this.sessionOutputs.delete(sessionId);
    }
  }

  /**
   * 列出所有活跃会话
   */
  listSessions() {
    return Array.from(this.sessions.values()).map(s => ({
      id: s.id,
      cwd: s.cwd,
      startTime: s.startTime
    }));
  }
}
