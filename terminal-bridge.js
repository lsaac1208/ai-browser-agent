// ============================================
// Terminal Bridge — 与 Native Host 通信
// ============================================

const NATIVE_HOST_NAME = 'ai_browser_agent';

const TerminalBridge = {
  _connected: false,
  _port: null,
  _pendingCallbacks: new Map(),
  _messageId: 0,

  /**
   * 检查 Native Host 是否可用
   */
  async isAvailable() {
    try {
      const result = await this.sendMessage({ type: 'ping' });
      return result && result.success;
    } catch {
      return false;
    }
  },

  /**
   * 发送消息到 Native Host
   */
  sendMessage(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendNativeMessage(
          NATIVE_HOST_NAME,
          message,
          (response) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve(response);
            }
          }
        );
      } catch (err) {
        reject(err);
      }
    });
  },

  /**
   * 执行本地命令
   */
  async executeLocal(command, options = {}) {
    const result = await this.sendMessage({
      type: 'exec',
      command,
      cwd: options.cwd,
      timeout: options.timeout || 30000,
      approved: options.approved === true
    });
    return result;
  },

  /**
   * 启动交互式 Shell 会话
   */
  async startShellSession(cwd, options = {}) {
    return this.sendMessage({
      type: 'shell_start',
      cwd,
      approved: options.approved === true
    });
  },

  /**
   * 向 Shell 会话发送输入
   */
  async sendShellInput(sessionId, input) {
    return this.sendMessage({
      type: 'shell_input',
      sessionId,
      input
    });
  },

  /**
   * 获取 Shell 会话输出
   */
  async getShellOutput(sessionId, since = 0) {
    return this.sendMessage({
      type: 'get_shell_output',
      sessionId,
      since
    });
  },

  /**
   * 结束 Shell 会话
   */
  async endShellSession(sessionId) {
    return this.sendMessage({
      type: 'shell_end',
      sessionId
    });
  },

  /**
   * 连接 SSH 服务器
   */
  async sshConnect(config) {
    return this.sendMessage({
      type: 'ssh_connect',
      ...config
    });
  },

  /**
   * 在 SSH 服务器执行命令
   */
  async sshExecute(sessionId, command, options = {}) {
    return this.sendMessage({
      type: 'ssh_exec',
      sessionId,
      command,
      approved: options.approved === true
    });
  },

  /**
   * 断开 SSH 连接
   */
  async sshDisconnect(sessionId) {
    return this.sendMessage({
      type: 'ssh_disconnect',
      sessionId
    });
  },

  /**
   * 列出所有 SSH 会话
   */
  async listSSHSessions() {
    return this.sendMessage({
      type: 'ssh_list_sessions'
    });
  }
};

// 导出到全局
if (typeof globalThis !== 'undefined') {
  globalThis.TerminalBridge = TerminalBridge;
}
