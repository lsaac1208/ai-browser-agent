/**
 * SSH 客户端模块
 */

import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { Security } from './security.js';

let Client;
try {
  const ssh2 = await import('ssh2');
  Client = ssh2.Client;
} catch {
  Client = null;
}

const security = new Security();

export class SSHClient {
  constructor() {
    this.sessions = new Map();
  }

  /**
   * 连接 SSH 服务器
   */
  async connect(config) {
    if (!Client) {
      throw new Error('SSH2 library not installed. Run: npm install ssh2');
    }

    const id = `ssh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    
    const connConfig = {
      host: config.host,
      port: config.port || 22,
      username: config.username,
      readyTimeout: config.timeout || 20000
    };

    // 认证方式
    if (config.password) {
      connConfig.password = config.password;
    } else if (config.privateKeyPath) {
      connConfig.privateKey = readFileSync(config.privateKeyPath);
      if (config.passphrase) {
        connConfig.passphrase = config.passphrase;
      }
    } else {
      // 默认尝试使用 ~/.ssh/id_rsa
      const defaultKeyPath = join(homedir(), '.ssh', 'id_rsa');
      try {
        connConfig.privateKey = readFileSync(defaultKeyPath);
      } catch {
        throw new Error(
          `未提供认证方式，且默认私钥 ~/.ssh/id_rsa 不存在。` +
          `请提供 password（密码）或 privateKeyPath（私钥文件路径）之一。`
        );
      }
    }

    return new Promise((resolve, reject) => {
      const conn = new Client();
      
      conn.on('ready', () => {
        const session = {
          id,
          conn,
          host: config.host,
          username: config.username,
          connectedAt: Date.now()
        };
        this.sessions.set(id, session);
        resolve(session);
      });

      conn.on('error', (err) => {
        reject(err);
      });

      conn.connect(connConfig);
    });
  }

  /**
   * 在远程服务器执行命令
   */
  async execute(sessionId, command) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`SSH session not found: ${sessionId}`);
    }

    return new Promise((resolve, reject) => {
      session.conn.exec(command, (err, stream) => {
        if (err) {
          resolve({ success: false, message: err.message });
          return;
        }

        let stdout = '';
        let stderr = '';

        stream.on('close', (code) => {
          resolve({
            success: code === 0,
            stdout: security.sanitizeText(stdout.trim()),
            stderr: security.sanitizeText(stderr.trim()),
            exitCode: code,
            command: security.sanitizeText(command)
          });
        });

        stream.on('data', (data) => {
          stdout += data.toString();
        });

        stream.stderr.on('data', (data) => {
          stderr += data.toString();
        });
      });
    });
  }

  /**
   * 断开 SSH 连接
   */
  async disconnect(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.conn.end();
      this.sessions.delete(sessionId);
    }
  }

  /**
   * 列出所有活跃 SSH 会话
   */
  listSessions() {
    return Array.from(this.sessions.values()).map(s => ({
      id: s.id,
      host: s.host,
      username: s.username,
      connectedAt: s.connectedAt
    }));
  }

  /**
   * 断开所有连接
   */
  disconnectAll() {
    for (const session of this.sessions.values()) {
      session.conn.end();
    }
    this.sessions.clear();
  }
}
