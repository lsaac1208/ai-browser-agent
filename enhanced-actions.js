// ============================================
// 增强 Chrome API — Cookie 和浏览数据管理
// 扩展现有 BrowserActions 对象
// ============================================

Object.assign(BrowserActions, {

  // ---- Cookie 管理 ----

  async getCookies({ domain }) {
    try {
      if (!domain) {
        return { success: false, data: [], message: '缺少 domain 参数' };
      }
      const cookies = await chrome.cookies.getAll({ domain });
      return { success: true, data: cookies };
    } catch (err) {
      return { success: false, data: [], message: `获取 Cookie 失败: ${err.message}` };
    }
  },

  async setCookie({ domain, name, value, path = '/', secure = true, httpOnly = false, expirationDate }) {
    try {
      if (!domain || !name) {
        return { success: false, message: '缺少必要参数: domain 和 name 为必填' };
      }
      const url = `http${secure ? 's' : ''}://${domain}`;
      const details = { url, name, value: value || '', path, secure, httpOnly };
      if (expirationDate) {
        details.expirationDate = expirationDate;
      }
      await chrome.cookies.set(details);
      return { success: true, message: `已设置 Cookie: ${name} (${domain})` };
    } catch (err) {
      return { success: false, message: `设置 Cookie 失败: ${err.message}` };
    }
  },

  async deleteCookie({ domain, name }) {
    try {
      if (!domain || !name) {
        return { success: false, message: '缺少必要参数: domain 和 name 为必填' };
      }
      const url = `https://${domain}`;
      await chrome.cookies.remove({ url, name });
      return { success: true, message: `已删除 Cookie: ${name} (${domain})` };
    } catch (err) {
      return { success: false, message: `删除 Cookie 失败: ${err.message}` };
    }
  },

  // ---- 浏览数据清除 ----

  async clearBrowsingData({ dataTypes = [], since = 0 }) {
    try {
      if (!Array.isArray(dataTypes) || dataTypes.length === 0) {
        return { success: false, message: '缺少 dataTypes 参数，需指定要清除的数据类型' };
      }
      const options = {};
      for (const type of dataTypes) {
        switch (type) {
          case 'cache': options.cache = true; break;
          case 'cookies': options.cookies = true; break;
          case 'history': options.history = true; break;
          case 'downloads': options.downloads = true; break;
          case 'formData': options.formData = true; break;
          case 'passwords': options.passwords = true; break;
          case 'localStorage': options.localStorage = true; break;
          default: break;
        }
      }
      await chrome.browsingData.remove({ since }, options);
      return { success: true, message: `已清除浏览数据: ${dataTypes.join(', ')}` };
    } catch (err) {
      return { success: false, message: `清除浏览数据失败: ${err.message}` };
    }
  }
});

// ============================================
// 增强 Chrome API — TTS、阅读列表、扩展管理、
// TopSites、标签页音频控制、标签页分组更新
// ============================================

Object.assign(BrowserActions, {

  // ---- 文本转语音 (TTS) ----

  async speak({ text, lang, rate }) {
    try {
      if (!text) {
        return { success: false, message: '缺少 text 参数' };
      }
      await new Promise((resolve, reject) => {
        chrome.tts.speak(text, {
          lang: lang || 'zh-CN',
          rate: rate || 1.0,
          onEvent(event) {
            if (event.type === 'end' || event.type === 'cancelled') resolve();
            if (event.type === 'error') reject(new Error(event.errorMessage || 'TTS 错误'));
          }
        });
      });
      return { success: true, message: `已朗读文本 (${(lang || 'zh-CN')})` };
    } catch (err) {
      return { success: false, message: `朗读失败: ${err.message}` };
    }
  },

  async stopSpeaking() {
    try {
      chrome.tts.stop();
      return { success: true, message: '已停止朗读' };
    } catch (err) {
      return { success: false, message: `停止朗读失败: ${err.message}` };
    }
  },

  // ---- 阅读列表 ----

  async addToReadingList({ title, url }) {
    try {
      if (!title || !url) {
        return { success: false, message: '缺少必要参数: title 和 url 为必填' };
      }
      await chrome.readingList.addEntry({ title, url, hasBeenRead: false });
      return { success: true, message: `已添加到阅读列表: ${title}` };
    } catch (err) {
      return { success: false, message: `添加阅读列表失败: ${err.message}` };
    }
  },

  async removeFromReadingList({ url }) {
    try {
      if (!url) {
        return { success: false, message: '缺少 url 参数' };
      }
      await chrome.readingList.removeEntry({ url });
      return { success: true, message: `已从阅读列表移除: ${url}` };
    } catch (err) {
      return { success: false, message: `移除阅读列表失败: ${err.message}` };
    }
  },

  async getReadingList() {
    try {
      const items = await chrome.readingList.query({});
      return { success: true, data: items };
    } catch (err) {
      return { success: false, data: [], message: `获取阅读列表失败: ${err.message}` };
    }
  },

  // ---- 扩展管理 ----

  async listExtensions() {
    try {
      const all = await chrome.management.getAll();
      const extensions = all.filter(ext => ext.type === 'extension');
      return { success: true, data: extensions };
    } catch (err) {
      return { success: false, data: [], message: `获取扩展列表失败: ${err.message}` };
    }
  },

  async toggleExtension({ id, enabled }) {
    try {
      if (!id || typeof enabled !== 'boolean') {
        return { success: false, message: '缺少必要参数: id 和 enabled (boolean) 为必填' };
      }
      await chrome.management.setEnabled(id, enabled);
      return { success: true, message: `扩展 ${id} 已${enabled ? '启用' : '禁用'}` };
    } catch (err) {
      return { success: false, message: `切换扩展状态失败: ${err.message}` };
    }
  },

  // ---- Top Sites ----

  async getTopSites() {
    try {
      const sites = await chrome.topSites.get();
      return { success: true, data: sites };
    } catch (err) {
      return { success: false, data: [], message: `获取常访问网站失败: ${err.message}` };
    }
  },

  // ---- 标签页音频控制 ----

  async muteTab({ tabId }) {
    try {
      if (tabId === undefined || tabId === null) {
        return { success: false, message: '缺少 tabId 参数' };
      }
      await chrome.tabs.update(tabId, { muted: true });
      return { success: true, message: `标签页 ${tabId} 已静音` };
    } catch (err) {
      return { success: false, message: `静音标签页失败: ${err.message}` };
    }
  },

  async unmuteTab({ tabId }) {
    try {
      if (tabId === undefined || tabId === null) {
        return { success: false, message: '缺少 tabId 参数' };
      }
      await chrome.tabs.update(tabId, { muted: false });
      return { success: true, message: `标签页 ${tabId} 已取消静音` };
    } catch (err) {
      return { success: false, message: `取消静音失败: ${err.message}` };
    }
  },

  // ---- 标签页分组更新 ----

  async updateTabGroup({ groupId, title, color, collapsed }) {
    try {
      if (groupId === undefined || groupId === null) {
        return { success: false, message: '缺少 groupId 参数' };
      }
      const updateProps = {};
      if (title !== undefined) updateProps.title = title;
      if (color !== undefined) updateProps.color = color;
      if (collapsed !== undefined) updateProps.collapsed = collapsed;
      await chrome.tabGroups.update(groupId, updateProps);
      return { success: true, message: `标签页分组 ${groupId} 已更新` };
    } catch (err) {
      return { success: false, message: `更新标签页分组失败: ${err.message}` };
    }
  }
});
