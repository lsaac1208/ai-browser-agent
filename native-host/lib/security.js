/**
 * 安全检查模块
 */

export class Security {
  constructor() {
    // 危险命令模式（正则）
    this.dangerousPatterns = [
      /rm\s+(-rf?|--recursive)\s+[\/~]/i,
      /rm\s+-[a-z]*f[a-z]*\s+[\/~]/i,
      /mkfs\./i,
      /dd\s+if=.*of=\/dev\//i,
      />\s*\/dev\/sd[a-z]/i,
      /format\s+[a-z]:/i,
      /del\s+\/[sf]/i,
      /shutdown/i,
      /reboot/i,
      /init\s+0/i,
      /halt/i,
      /poweroff/i,
      /:(){ :|:& };:/,
      /fork\s*bomb/i,
      />\s*\/etc\/passwd/i,
      />\s*\/etc\/shadow/i,
      /chmod\s+-R\s+777\s+\//i,
      /chown\s+-R\s+.*\s+\//i,
    ];

    // 需要确认的命令前缀
    this.confirmPatterns = [
      /^sudo\s+/i,
      /^su\s+/i,
      /rm\s+-/i,
      /apt\s+(remove|purge)/i,
      /yum\s+remove/i,
      /brew\s+uninstall/i,
      /npm\s+uninstall\s+-g/i,
      /pip\s+uninstall/i,
      /docker\s+(rm|rmi|system\s+prune)/i,
      /git\s+(push\s+--force|reset\s+--hard)/i,
    ];

    // 完全阻止的命令
    this.blockedCommands = [
      'rm -rf /',
      'rm -rf /*',
      'rm -rf ~',
      'rm -rf ~/*',
      ':(){:|:&};:',
      'mkfs',
      'dd if=/dev/zero of=/dev/sda',
    ];

    this.allowedEnvironmentKeys = new Set([
      'APPDATA',
      'COLORTERM',
      'COMSPEC',
      'HOME',
      'HOMEDRIVE',
      'HOMEPATH',
      'LANG',
      'LC_ALL',
      'LC_CTYPE',
      'LOCALAPPDATA',
      'LOGNAME',
      'NUMBER_OF_PROCESSORS',
      'OS',
      'PATH',
      'PATHEXT',
      'PROCESSOR_ARCHITECTURE',
      'PROCESSOR_IDENTIFIER',
      'PROCESSOR_LEVEL',
      'PROCESSOR_REVISION',
      'PROGRAMDATA',
      'PROGRAMFILES',
      'PROGRAMFILES(X86)',
      'PUBLIC',
      'SHELL',
      'SYSTEMROOT',
      'TEMP',
      'TERM',
      'TMP',
      'TMPDIR',
      'USER',
      'USERNAME',
      'USERPROFILE',
      'WINDIR',
    ]);

    this.sensitiveEnvironmentKeyPatterns = [
      /TOKEN/i,
      /SECRET/i,
      /PASSWORD/i,
      /PASSWD/i,
      /API(?:_|-)KEY/i,
      /ACCESS(?:_|-)KEY/i,
      /PRIVATE(?:_|-)KEY/i,
      /CREDENTIAL/i,
      /COOKIE/i,
      /SESSION/i,
    ];

    this.redactionPatterns = [
      [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
      [/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]'],
      [/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED_AWS_ACCESS_KEY]'],
      [/\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_GITHUB_TOKEN]'],
      [/\b((?:sk|pk|rk)-[A-Za-z0-9]{16,})\b/g, '[REDACTED_API_KEY]'],
      [/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|COOKIE|CREDENTIAL)[A-Za-z0-9_]*)=([^\s]+)/gi, '$1=[REDACTED]'],
      [/"((?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|cookie|credential)[^"]*)"\s*:\s*"([^"]*)"/gi, '"$1":"[REDACTED]"'],
      [/'((?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|cookie|credential)[^']*)'\s*:\s*'([^']*)'/gi, '\'$1\':\'[REDACTED]\''],
      [/(https?:\/\/[^\s/@:]+:)([^@\s/]+)@/gi, '$1[REDACTED]@'],
    ];
  }

  normalizeEnvironmentKey(key) {
    return String(key || '').toUpperCase();
  }

  isSensitiveEnvironmentKey(key) {
    return this.sensitiveEnvironmentKeyPatterns.some((pattern) => pattern.test(String(key || '')));
  }

  createSafeEnvironment(baseEnv = process.env, overrides = {}) {
    const safeEnv = {};
    const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};

    for (const [key, value] of Object.entries(source)) {
      if (!this.allowedEnvironmentKeys.has(this.normalizeEnvironmentKey(key))) {
        continue;
      }
      if (this.isSensitiveEnvironmentKey(key)) {
        continue;
      }
      if (value !== undefined && value !== null) {
        safeEnv[key] = String(value);
      }
    }

    for (const [key, value] of Object.entries(overrides || {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_()]*$/.test(key)) {
        continue;
      }
      if (this.isSensitiveEnvironmentKey(key)) {
        continue;
      }
      if (value !== undefined && value !== null) {
        safeEnv[key] = String(value);
      }
    }

    return safeEnv;
  }

  sanitizeText(value) {
    if (typeof value !== 'string' || !value) {
      return value;
    }

    let sanitized = value;
    for (const [pattern, replacement] of this.redactionPatterns) {
      sanitized = sanitized.replace(pattern, replacement);
    }

    return sanitized;
  }

  sanitizeData(value, depth = 0) {
    if (depth > 5 || value === null || value === undefined) {
      return value;
    }

    if (typeof value === 'string') {
      return this.sanitizeText(value);
    }

    if (Array.isArray(value)) {
      return value.map((item) => this.sanitizeData(item, depth + 1));
    }

    if (typeof value === 'object') {
      const output = {};
      for (const [key, item] of Object.entries(value)) {
        if (this.isSensitiveEnvironmentKey(key)) {
          output[key] = '[REDACTED]';
          continue;
        }
        output[key] = this.sanitizeData(item, depth + 1);
      }
      return output;
    }

    return value;
  }

  sanitizeResult(result) {
    if (!result || typeof result !== 'object') {
      return result;
    }
    return this.sanitizeData(result);
  }

  /**
   * 检查命令是否安全
   */
  checkCommand(command) {
    if (!command || typeof command !== 'string') {
      return { allowed: false, reason: 'Invalid command' };
    }

    const trimmed = command.trim().toLowerCase();

    if (!trimmed) {
      return { allowed: false, reason: 'Empty command' };
    }

    // 检查完全阻止的命令
    for (const blocked of this.blockedCommands) {
      if (trimmed.includes(blocked.toLowerCase())) {
        return { 
          allowed: false, 
          reason: `Blocked dangerous command: ${blocked}`,
          severity: 'critical'
        };
      }
    }

    // 检查危险模式
    for (const pattern of this.dangerousPatterns) {
      if (pattern.test(command)) {
        return { 
          allowed: false, 
          reason: `Command matches dangerous pattern: ${pattern}`,
          severity: 'high'
        };
      }
    }

    // 检查需要确认的命令
    for (const pattern of this.confirmPatterns) {
      if (pattern.test(command)) {
        return { 
          allowed: true, 
          requireConfirm: true,
          reason: `Command may be destructive`,
          severity: 'medium'
        };
      }
    }

    return { allowed: true };
  }

  validateWorkingDirectory(cwd) {
    if (cwd === undefined || cwd === null || cwd === '') {
      return { valid: true };
    }

    if (typeof cwd !== 'string') {
      return { valid: false, reason: 'Invalid working directory', code: 'INVALID_WORKING_DIRECTORY' };
    }

    if (cwd.length > 4096 || /[\0\r\n]/.test(cwd)) {
      return { valid: false, reason: 'Unsafe working directory', code: 'UNSAFE_WORKING_DIRECTORY' };
    }

    return { valid: true };
  }

  validateSSHConfig(config) {
    if (!config || typeof config !== 'object') {
      return { valid: false, reason: 'Invalid SSH config', code: 'INVALID_SSH_CONFIG' };
    }

    if (!config.host || typeof config.host !== 'string' || /[\s\0\r\n]/.test(config.host) || config.host.length > 255) {
      return { valid: false, reason: 'Invalid SSH host', code: 'INVALID_SSH_HOST' };
    }

    if (!config.username || typeof config.username !== 'string' || /[\0\r\n]/.test(config.username) || config.username.length > 256) {
      return { valid: false, reason: 'Invalid SSH username', code: 'INVALID_SSH_USERNAME' };
    }

    if (config.port !== undefined) {
      const port = Number(config.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { valid: false, reason: 'Invalid SSH port', code: 'INVALID_SSH_PORT' };
      }
    }

    if (config.privateKeyPath !== undefined && (typeof config.privateKeyPath !== 'string' || /[\0\r\n]/.test(config.privateKeyPath))) {
      return { valid: false, reason: 'Invalid SSH private key path', code: 'INVALID_SSH_PRIVATE_KEY_PATH' };
    }

    if (config.password !== undefined && typeof config.password !== 'string') {
      return { valid: false, reason: 'Invalid SSH password', code: 'INVALID_SSH_PASSWORD' };
    }

    return { valid: true };
  }

  /**
   * 记录命令执行日志
   */
  logCommand(command, result, context = {}) {
    const safeResult = this.sanitizeResult(result) || {};
    this.logSecurityEvent('command', {
      success: safeResult.success,
      exitCode: safeResult.exitCode,
      command: this.sanitizeText(command),
      ...safeResult,
    }, context);
  }

  logSecurityEvent(action, result = {}, context = {}) {
    const safeResult = this.sanitizeData(result) || {};
    const safeContext = this.sanitizeData(context) || {};
    const logEntry = {
      timestamp: new Date().toISOString(),
      action,
      success: safeResult.success !== false,
      code: safeResult.code || null,
      severity: safeResult.severity || safeContext.severity || null,
      message: safeResult.message || null,
      ...safeContext
    };

    console.error(JSON.stringify(this.sanitizeData(logEntry)));
  }
}
