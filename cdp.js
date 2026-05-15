// ============================================
// CDP 引擎 — 基于 chrome.debugger 的 DevTools Protocol 交互
// ============================================

const CDPEngine = {
  // 内部状态：跟踪已附加 debugger 的标签页
  _attachedTabs: new Map(), // tabId -> { attached: true }
  _lastDetachReasons: new Map(),
  _detachListenerInstalled: false,

  _installDetachListener() {
    if (this._detachListenerInstalled || !chrome?.debugger?.onDetach?.addListener) return;
    chrome.debugger.onDetach.addListener((source, reason) => {
      this._recordDetach(source && source.tabId, reason || 'unknown');
    });
    this._detachListenerInstalled = true;
  },

  _recordDetach(tabId, reason) {
    if (typeof tabId !== 'number') return;
    this._attachedTabs.delete(tabId);
    this._lastDetachReasons.set(tabId, {
      tabId,
      reason: reason || 'unknown',
      at: Date.now(),
    });
  },

  getLastDetachReason(tabId) {
    return this._lastDetachReasons.get(tabId) || null;
  },

  /**
   * 检查并（必要时）请求 debugger 权限。
   * 当前版本 debugger 在 manifest.permissions 中，此函数会快速通过；
   * 未来若将 debugger 迁移到 optional_permissions，此处会在需要时发起请求。
   * 注意：chrome.permissions.request 必须在用户手势上下文中触发，后台 SW 中可能失败，
   * 此时返回明确错误提示用户通过 UI 手动授权。
   */
  async ensureDebuggerPermission() {
    if (!chrome?.permissions?.contains) {
      // 老版 Chrome 或测试环境，假设权限已授予
      return { success: true };
    }
    try {
      const granted = await chrome.permissions.contains({ permissions: ['debugger'] });
      if (granted) return { success: true };
    } catch {
      // 权限 API 异常时不阻塞主流程
      return { success: true };
    }
    if (chrome.permissions.request) {
      try {
        const granted = await chrome.permissions.request({ permissions: ['debugger'] });
        if (granted) return { success: true };
        return {
          success: false,
          message: 'debugger 权限被用户拒绝，CDP 相关功能将不可用',
          code: 'DEBUGGER_PERMISSION_DENIED',
        };
      } catch (err) {
        return {
          success: false,
          message: `debugger 权限请求失败（可能需在用户手势下发起）：${err.message}`,
          code: 'DEBUGGER_PERMISSION_REQUEST_FAILED',
        };
      }
    }
    return {
      success: false,
      message: 'debugger 权限未授予',
      code: 'DEBUGGER_PERMISSION_REQUIRED',
    };
  },

  /**
   * 附加 debugger 到指定标签页（幂等操作）
   * 如果已附加则直接返回成功，不会重复附加
   */
  async attach(tabId) {
    this._installDetachListener();
    if (this._attachedTabs.has(tabId)) {
      return { success: true, message: `标签页 ${tabId} 已附加 debugger` };
    }
    const permissionCheck = await this.ensureDebuggerPermission();
    if (!permissionCheck.success) {
      return permissionCheck;
    }
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
      this._attachedTabs.set(tabId, { attached: true });
      this._lastDetachReasons.delete(tabId);
      return { success: true, message: `已附加 debugger 到标签页 ${tabId}` };
    } catch (err) {
      // 如果已经附加（由外部或竞态条件导致），也视为成功
      if (err.message && err.message.includes('Already attached')) {
        this._attachedTabs.set(tabId, { attached: true });
        this._lastDetachReasons.delete(tabId);
        return { success: true, message: `标签页 ${tabId} 已附加 debugger` };
      }
      return { success: false, message: `附加 debugger 失败: ${err.message}` };
    }
  },

  /**
   * 分离 debugger 并清理状态
   */
  async detach(tabId) {
    if (!this._attachedTabs.has(tabId)) {
      return { success: true, message: `标签页 ${tabId} 未附加 debugger` };
    }
    try {
      await chrome.debugger.detach({ tabId });
      this._attachedTabs.delete(tabId);
      return { success: true, message: `已分离标签页 ${tabId} 的 debugger` };
    } catch (err) {
      // 即使分离失败也清理本地状态，避免状态不一致
      this._attachedTabs.delete(tabId);
      return { success: false, message: `分离 debugger 失败: ${err.message}` };
    }
  },

  /**
   * 发送原始 CDP 命令，自动确保 debugger 已附加
   */
  async sendCommand(tabId, method, params = {}) {
    try {
      await this._ensureAttached(tabId);
      return await chrome.debugger.sendCommand({ tabId }, method, params);
    } catch (err) {
      const detachInfo = this._lastDetachReasons.get(tabId);
      if (detachInfo) {
        throw new Error(`CDP 命令失败（上次断开原因: ${detachInfo.reason}）: ${err.message}`);
      }
      throw err;
    }
  },

  /**
   * 内部辅助：确保 debugger 已附加到目标标签页
   * 如果未附加则自动调用 attach
   */
  async _ensureAttached(tabId) {
    if (!this._attachedTabs.has(tabId)) {
      const result = await this.attach(tabId);
      if (!result.success) {
        throw new Error(result.message);
      }
    }
  },

  // ============================================
  // DOM 交互方法
  // ============================================

  /**
   * 获取元素边界矩形
   * 返回 { x, y, width, height } 或 null（元素不存在时）
   */
  async _getElementBounds(tabId, selector) {
    const result = await this.sendCommand(tabId, 'Runtime.evaluate', {
      expression: `(function() {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      })()`,
      returnByValue: true
    });
    return (result && result.result && result.result.value) || null;
  },

  /**
   * 滚动元素到可视区域
   */
  async _scrollIntoView(tabId, selector) {
    await this.sendCommand(tabId, 'Runtime.evaluate', {
      expression: `(function() {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (el) el.scrollIntoView({ block: 'center', inline: 'center' });
      })()`,
      returnByValue: true
    });
  },

  /**
   * 点击操作：定位元素 → 滚动到可视区 → 计算中心坐标 → 派发鼠标事件
   * 支持通过 selector 定位或直接传入 x, y 坐标
   */
  async click(tabId, { selector, x, y } = {}) {
    try {
      let clickX, clickY;

      if (selector) {
        const bounds = await this._getElementBounds(tabId, selector);
        if (!bounds) {
          return { success: false, message: `元素未找到: ${selector}` };
        }
        await this._scrollIntoView(tabId, selector);
        // 滚动后重新获取边界（位置可能变化）
        const updatedBounds = await this._getElementBounds(tabId, selector);
        clickX = updatedBounds.x + updatedBounds.width / 2;
        clickY = updatedBounds.y + updatedBounds.height / 2;
      } else if (x !== undefined && y !== undefined) {
        clickX = x;
        clickY = y;
      } else {
        return { success: false, message: '需要提供 selector 或 x/y 坐标' };
      }

      await this.sendCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: clickX,
        y: clickY,
        button: 'left',
        clickCount: 1
      });
      await this.sendCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: clickX,
        y: clickY,
        button: 'left',
        clickCount: 1
      });

      return { success: true, message: selector ? `已点击元素: ${selector}` : `已点击坐标: (${clickX}, ${clickY})` };
    } catch (err) {
      return { success: false, message: `点击失败: ${err.message}` };
    }
  },

  /**
   * 输入文本：聚焦元素 → 可选清除 → 逐字符派发键盘事件
   */
  async type(tabId, { selector, text, clearFirst = false } = {}) {
    try {
      if (!selector) {
        return { success: false, message: '需要提供 selector' };
      }

      // 聚焦目标输入框
      const focusResult = await this.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `(function() {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return false;
          el.focus();
          return true;
        })()`,
        returnByValue: true
      });

      if (!focusResult || !focusResult.result || !focusResult.result.value) {
        return { success: false, message: `元素未找到: ${selector}` };
      }

      // 清除现有内容
      if (clearFirst) {
        // Select all (Ctrl+A) then delete
        await this.sendCommand(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'a',
          code: 'KeyA',
          modifiers: 2 // Ctrl
        });
        await this.sendCommand(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'a',
          code: 'KeyA',
          modifiers: 2
        });
        await this.sendCommand(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Backspace',
          code: 'Backspace'
        });
        await this.sendCommand(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Backspace',
          code: 'Backspace'
        });
      }

      // 逐字符输入
      for (const char of text) {
        await this.sendCommand(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: char,
          text: char
        });
        await this.sendCommand(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: char
        });
      }

      return { success: true, message: `已输入文本到 ${selector}` };
    } catch (err) {
      return { success: false, message: `输入失败: ${err.message}` };
    }
  },

  /**
   * 滚动操作：支持按元素、按像素、到顶/底部
   */
  async scroll(tabId, { selector, direction = 'down', amount = 300, toTop = false, toBottom = false } = {}) {
    try {
      if (toTop) {
        await this.sendCommand(tabId, 'Runtime.evaluate', {
          expression: 'window.scrollTo(0, 0)',
          returnByValue: true
        });
        return { success: true, message: '已滚动到页面顶部' };
      }

      if (toBottom) {
        await this.sendCommand(tabId, 'Runtime.evaluate', {
          expression: 'window.scrollTo(0, document.body.scrollHeight)',
          returnByValue: true
        });
        return { success: true, message: '已滚动到页面底部' };
      }

      if (selector) {
        await this.sendCommand(tabId, 'Runtime.evaluate', {
          expression: `(function() {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (el) el.scrollIntoView({ block: 'center', inline: 'center' });
          })()`,
          returnByValue: true
        });
        return { success: true, message: `已滚动到元素: ${selector}` };
      }

      // 按像素滚动
      const deltaY = direction === 'up' ? -amount : amount;
      const deltaX = direction === 'left' ? -amount : (direction === 'right' ? amount : 0);
      await this.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `window.scrollBy(${deltaX}, ${deltaY})`,
        returnByValue: true
      });
      return { success: true, message: `已滚动 ${direction} ${amount}px` };
    } catch (err) {
      return { success: false, message: `滚动失败: ${err.message}` };
    }
  },

  /**
   * 悬停操作：移动鼠标到元素中心并派发 mouseMoved 事件
   */
  async hover(tabId, { selector } = {}) {
    try {
      if (!selector) {
        return { success: false, message: '需要提供 selector' };
      }

      const bounds = await this._getElementBounds(tabId, selector);
      if (!bounds) {
        return { success: false, message: `元素未找到: ${selector}` };
      }

      const centerX = bounds.x + bounds.width / 2;
      const centerY = bounds.y + bounds.height / 2;

      await this.sendCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: centerX,
        y: centerY
      });

      return { success: true, message: `已悬停在元素: ${selector}` };
    } catch (err) {
      return { success: false, message: `悬停失败: ${err.message}` };
    }
  },

  /**
   * 选择下拉选项：设置 select 值并派发 change 事件
   */
  async selectOption(tabId, { selector, value } = {}) {
    try {
      if (!selector || value === undefined) {
        return { success: false, message: '需要提供 selector 和 value' };
      }

      const result = await this.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `(function() {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return { found: false };
          el.value = ${JSON.stringify(value)};
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { found: true };
        })()`,
        returnByValue: true
      });

      if (!result || !result.result || !result.result.value || !result.result.value.found) {
        return { success: false, message: `元素未找到: ${selector}` };
      }

      return { success: true, message: `已选择 ${selector} 的值为: ${value}` };
    } catch (err) {
      return { success: false, message: `选择失败: ${err.message}` };
    }
  },

  /**
   * 等待元素出现：500ms 间隔轮询 DOM，默认 10 秒超时
   */
  async waitForElement(tabId, { selector, timeout = 10000 } = {}) {
    if (!selector) {
      return { success: false, found: false, message: '需要提供 selector' };
    }

    const startTime = Date.now();
    const interval = 500;

    while (Date.now() - startTime < timeout) {
      const result = await this.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `!!document.querySelector(${JSON.stringify(selector)})`,
        returnByValue: true
      });

      if (result && result.result && result.result.value === true) {
        return { success: true, found: true, message: `元素已找到: ${selector}` };
      }

      await new Promise(resolve => setTimeout(resolve, interval));
    }

    return { success: false, found: false, message: `等待元素超时 (${timeout}ms): ${selector}` };
  },

  // ============================================
  // 导航方法
  // ============================================

  /**
   * 导航到指定 URL，等待页面加载完成
   * 使用 Page.navigate 发起导航，然后轮询 document.readyState 直到 'complete'
   */
  async navigate(tabId, { url } = {}) {
    try {
      if (!url) {
        return { success: false, message: '需要提供 url' };
      }

      const urlEvaluation = globalThis.RuntimeCore?.SecurityPolicy?.evaluateUrl?.(url, {
        surface: 'cdp',
        source: 'CDPEngine.navigate',
        userInitiated: false,
      });
      if (urlEvaluation && urlEvaluation.decision !== 'allow') {
        return urlEvaluation.result || { success: false, message: '安全策略禁止访问该 URL' };
      }

      await this.sendCommand(tabId, 'Page.enable');
      await this.sendCommand(tabId, 'Page.navigate', { url });

      // 轮询 document.readyState 直到 'complete'，最多等待 30 秒
      const timeout = 30000;
      const interval = 500;
      const startTime = Date.now();

      while (Date.now() - startTime < timeout) {
        try {
          const result = await this.sendCommand(tabId, 'Runtime.evaluate', {
            expression: 'document.readyState',
            returnByValue: true
          });
          if (result && result.result && result.result.value === 'complete') {
            return { success: true, message: `已导航到: ${url}` };
          }
        } catch (_) {
          // 页面导航期间可能暂时无法执行脚本，忽略错误继续轮询
        }
        await new Promise(resolve => setTimeout(resolve, interval));
      }

      return { success: false, message: `导航超时 (${timeout}ms): ${url}` };
    } catch (err) {
      return { success: false, message: `导航失败: ${err.message}` };
    }
  },

  /**
   * 后退到上一个历史记录
   */
  async goBack(tabId) {
    try {
      await this.sendCommand(tabId, 'Runtime.evaluate', {
        expression: 'history.back()',
        returnByValue: true
      });
      return { success: true, message: '已后退到上一页' };
    } catch (err) {
      return { success: false, message: `后退失败: ${err.message}` };
    }
  },

  /**
   * 前进到下一个历史记录
   */
  async goForward(tabId) {
    try {
      await this.sendCommand(tabId, 'Runtime.evaluate', {
        expression: 'history.forward()',
        returnByValue: true
      });
      return { success: true, message: '已前进到下一页' };
    } catch (err) {
      return { success: false, message: `前进失败: ${err.message}` };
    }
  },

  /**
   * 重新加载当前页面
   */
  async reload(tabId) {
    try {
      await this.sendCommand(tabId, 'Page.reload');
      return { success: true, message: '已重新加载页面' };
    } catch (err) {
      return { success: false, message: `重新加载失败: ${err.message}` };
    }
  },

  // ============================================
  // 元素截图
  // ============================================

  /**
   * 对指定元素截图：获取元素边界 → 使用 Page.captureScreenshot 的 clip 参数截取
   * 返回 { success, data (base64), message }
   */
  async elementScreenshot(tabId, { selector } = {}) {
    try {
      if (!selector) {
        return { success: false, data: null, message: '需要提供 selector' };
      }

      await this._scrollIntoView(tabId, selector);
      const bounds = await this._getElementBounds(tabId, selector);
      if (!bounds) {
        return { success: false, data: null, message: `元素未找到: ${selector}` };
      }

      const screenshot = await this.sendCommand(tabId, 'Page.captureScreenshot', {
        format: 'png',
        clip: {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          scale: 1
        }
      });

      const data = (screenshot && screenshot.data) || null;
      if (!data) {
        return { success: false, data: null, message: '截图数据为空' };
      }

      return { success: true, data, message: `已截取元素: ${selector}` };
    } catch (err) {
      return { success: false, data: null, message: `元素截图失败: ${err.message}` };
    }
  },

  /**
   * 整页截图（含滚动区域）：
   * 1. Page.getLayoutMetrics 拿到 cssContentSize（完整文档尺寸）
   * 2. Page.captureScreenshot({ captureBeyondViewport: true, clip: full-doc }) 一次性抓长图
   * 与 chrome.tabs.captureVisibleTab（仅视口）互补。
   * 返回 { success, data (base64), width, height, message }
   */
  async fullPageScreenshot(tabId, { format = 'png', quality } = {}) {
    try {
      await this._ensureAttached(tabId);
      await this.sendCommand(tabId, 'Page.enable');

      // cssContentSize 是按 CSS 像素计的完整文档尺寸（即使未滚动到的部分也算）
      const metrics = await this.sendCommand(tabId, 'Page.getLayoutMetrics', {});
      const content = (metrics && (metrics.cssContentSize || metrics.contentSize)) || null;
      if (!content || !content.width || !content.height) {
        return { success: false, data: null, message: '无法获取页面布局尺寸（Page.getLayoutMetrics 返回异常）' };
      }

      const params = {
        format,
        captureBeyondViewport: true,
        clip: {
          x: 0,
          y: 0,
          width: content.width,
          height: content.height,
          scale: 1,
        },
      };
      if (format === 'jpeg' && typeof quality === 'number') {
        params.quality = Math.max(0, Math.min(100, quality));
      }

      const screenshot = await this.sendCommand(tabId, 'Page.captureScreenshot', params);
      const data = (screenshot && screenshot.data) || null;
      if (!data) {
        return { success: false, data: null, message: '整页截图数据为空' };
      }
      return {
        success: true,
        data,
        width: content.width,
        height: content.height,
        message: `已截取整页 ${Math.round(content.width)}×${Math.round(content.height)} (${format})`,
      };
    } catch (err) {
      return { success: false, data: null, message: `整页截图失败: ${err && err.message ? err.message : err}` };
    }
  },

  /**
   * 检测当前页面是否需要登录
   * 通过检查常见的登录表单特征来判断
   * @param {number} tabId
   * @returns {{ success: boolean, needsLogin: boolean, indicators: string[], message: string }}
   */
  async checkLoginRequired(tabId) {
    try {
      await this._ensureAttached(tabId);
      const result = await this.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `(function() {
          const indicators = [];
          const url = location.href.toLowerCase();
          const text = document.body ? document.body.innerText.slice(0, 3000).toLowerCase() : '';
          const html = document.body ? document.body.innerHTML.slice(0, 5000).toLowerCase() : '';

          // URL 特征
          if (/login|signin|sign-in|auth|sso|cas|passport/.test(url)) indicators.push('URL 包含登录关键词');
          if (/redirect.*login|returnurl|redirect_uri/.test(url)) indicators.push('URL 包含登录重定向参数');

          // 表单特征
          const passwordInputs = document.querySelectorAll('input[type="password"]');
          if (passwordInputs.length > 0) indicators.push('页面包含密码输入框');

          const loginForms = document.querySelectorAll('form[action*="login"], form[action*="signin"], form[action*="auth"]');
          if (loginForms.length > 0) indicators.push('页面包含登录表单');

          // 文本特征
          if (/请登录|请先登录|登录后|需要登录|sign in|log in|please login/.test(text)) indicators.push('页面文本提示需要登录');
          if (/用户名|账号|手机号|邮箱.*密码|username.*password/.test(text)) indicators.push('页面包含用户名密码提示');

          // 验证码
          if (/验证码|captcha|verify/.test(html)) indicators.push('页面包含验证码');

          return { indicators, needsLogin: indicators.length >= 2 };
        })()`,
        returnByValue: true
      });

      var value = (result && result.result && result.result.value) || null;
      if (!value) return { success: true, needsLogin: false, indicators: [], message: '无法检测' };

      return {
        success: true,
        needsLogin: value.needsLogin,
        indicators: value.indicators,
        message: value.needsLogin ? '⚠️ 该页面可能需要登录: ' + value.indicators.join(', ') : '页面无需登录'
      };
    } catch (err) {
      return { success: false, needsLogin: false, indicators: [], message: '检测失败: ' + err.message };
    }
  }
};

globalThis.CDPEngine = CDPEngine;
