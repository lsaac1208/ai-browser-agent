// ============================================
// 浏览器动作层 — AI 可调用的所有能力
// ============================================

const getRuntimeCore = () => globalThis.RuntimeCore || null;

// ============================================
// 下载工具：把 data URL / base64 落盘到浏览器下载目录
// ============================================
// 背景：MV3 service worker 里 chrome.downloads.download({ url: "data:..." })
//       对大 data URL（整页长图轻松 10MB+）会静默失败，
//       甚至报 "Failed to initiate download" 而用户下载目录空空。
//       标准解法是 fetch(dataUrl) → Blob → URL.createObjectURL → 下载 blob URL。
// 额外保障：用 chrome.downloads.onChanged 等 state='complete'，
//           拿到 Chrome 实际写入的 filename（可能被去重改名）和 totalBytes，
//           这样 AI 告诉用户"保存到 xx.png"才是真的。
function _waitForDownloadSettled(downloadId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const listener = (delta) => {
      if (delta.id !== downloadId) return;
      // Chrome 对 state 的更新：in_progress → complete | interrupted
      if (delta.state && delta.state.current === 'complete') {
        settled = true;
        chrome.downloads.onChanged.removeListener(listener);
        chrome.downloads.search({ id: downloadId }).then((items) => {
          const item = items && items[0];
          resolve({
            ok: true,
            filename: item?.filename || null,
            totalBytes: item?.totalBytes ?? item?.bytesReceived ?? null,
          });
        }).catch(() => resolve({ ok: true, filename: null, totalBytes: null }));
      } else if (delta.state && delta.state.current === 'interrupted') {
        settled = true;
        chrome.downloads.onChanged.removeListener(listener);
        resolve({ ok: false, reason: delta.error?.current || 'interrupted' });
      }
    };
    chrome.downloads.onChanged.addListener(listener);
    setTimeout(() => {
      if (settled) return;
      chrome.downloads.onChanged.removeListener(listener);
      // 超时不算失败——大文件写盘可能慢，我们只是不再等；后续通过 search 确认。
      chrome.downloads.search({ id: downloadId }).then((items) => {
        const item = items && items[0];
        if (item && item.state === 'complete') {
          resolve({ ok: true, filename: item.filename, totalBytes: item.totalBytes });
        } else if (item && item.state === 'interrupted') {
          resolve({ ok: false, reason: item.error || 'interrupted' });
        } else {
          resolve({ ok: false, reason: 'timeout', pendingFilename: item?.filename || null });
        }
      }).catch(() => resolve({ ok: false, reason: 'timeout' }));
    }, timeoutMs);
  });
}

async function downloadViaBlob({ dataUrl, base64, mimeType, filename, saveAs = false, waitTimeoutMs = 10000 }) {
  if (!filename) {
    return { success: false, message: 'downloadViaBlob 需要 filename' };
  }
  // 组装最终 data URL（fetch 会把它解成 Blob，比手写 atob 快、且流式）
  const sourceUrl = dataUrl || `data:${mimeType || 'application/octet-stream'};base64,${base64 || ''}`;

  let blob;
  try {
    const res = await fetch(sourceUrl);
    if (!res.ok) {
      return { success: false, message: `fetch data URL 失败（HTTP ${res.status}）` };
    }
    blob = await res.blob();
  } catch (err) {
    return { success: false, message: `把 data URL 转成 Blob 失败：${err && err.message ? err.message : err}` };
  }

  let objectUrl;
  try {
    objectUrl = URL.createObjectURL(blob);
  } catch (err) {
    return { success: false, message: `URL.createObjectURL 失败：${err && err.message ? err.message : err}` };
  }

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: objectUrl,
      filename,
      saveAs: Boolean(saveAs),
    });
  } catch (err) {
    // 发起就失败 —— 例如 filename 非法、被扩展 downloads.shelf 策略拦下
    try { URL.revokeObjectURL(objectUrl); } catch {}
    return {
      success: false,
      message: `chrome.downloads.download 发起失败：${err && err.message ? err.message : err}`,
    };
  }

  if (typeof downloadId !== 'number') {
    // 某些错误分支 API 会 resolve 成 undefined（官方文档标注为 lastError 情形）
    try { URL.revokeObjectURL(objectUrl); } catch {}
    const lastErr = chrome.runtime?.lastError?.message || '未知错误';
    return { success: false, message: `chrome.downloads.download 未返回 downloadId：${lastErr}` };
  }

  // 等下载确实完成（或 interrupted/timeout）再 revoke，避免 Chrome 还没读完 blob 就被回收
  const settled = await _waitForDownloadSettled(downloadId, waitTimeoutMs);
  // revoke 总得做，否则 SW 生命周期内 ObjectURL 会一直占着
  try { URL.revokeObjectURL(objectUrl); } catch {}

  if (!settled.ok) {
    return {
      success: false,
      downloadId,
      message: `下载未完成（${settled.reason}）。Chrome 已分配 downloadId=${downloadId}${settled.pendingFilename ? `，临时文件 ${settled.pendingFilename}` : ''}，请到浏览器下载管理 chrome://downloads 确认，或重试并换一个 filename。`,
    };
  }

  return {
    success: true,
    downloadId,
    savedTo: settled.filename || filename, // Chrome 可能把 a.png 改成 a (1).png 去重
    sizeBytes: settled.totalBytes ?? blob.size,
  };
}

function requireUrlAccess(url, source) {
  const evaluation = getRuntimeCore()?.SecurityPolicy?.evaluateUrl?.(url, {
    surface: 'browser-action',
    source,
    userInitiated: false,
  });

  if (!evaluation || evaluation.decision === 'allow') {
    return null;
  }

  return evaluation.result || getRuntimeCore()?.fail?.(
    'SECURITY_URL_BLOCKED',
    '安全策略禁止访问该 URL',
    { url }
  ) || {
    success: false,
    error: { code: 'SECURITY_URL_BLOCKED', message: '安全策略禁止访问该 URL' },
    message: '安全策略禁止访问该 URL',
    url,
  };
}

const BrowserActions = {

  // ---- 标签页管理 ----
  async closeTabs({ match }) {
    const tabs = await chrome.tabs.query({ url: match });
    if (tabs.length === 0) return { success: true, message: '没有找到匹配的标签页' };
    await chrome.tabs.remove(tabs.map(t => t.id));
    return { success: true, message: `已关闭 ${tabs.length} 个标签页` };
  },

  async openTab({ url, active = true }) {
    const urlError = requireUrlAccess(url, 'BrowserActions.openTab');
    if (urlError) return urlError;
    const tab = await chrome.tabs.create({ url, active });
    return { success: true, message: `已打开 ${url}`, tabId: tab.id };
  },

  async listTabs() {
    const tabs = await chrome.tabs.query({});
    return {
      success: true,
      data: tabs.map(t => ({ id: t.id, title: t.title, url: t.url, active: t.active }))
    };
  },

  async switchTab({ tabId }) {
    await chrome.tabs.update(tabId, { active: true });
    return { success: true, message: `已切换到标签页 ${tabId}` };
  },

  async groupTabs({ groupBy = 'domain' }) {
    const tabs = await chrome.tabs.query({});
    const groups = {};
    for (const tab of tabs) {
      const key = groupBy === 'domain' ? new URL(tab.url).hostname : tab.title;
      if (!groups[key]) groups[key] = [];
      groups[key].push(tab.id);
    }
    for (const [title, tabIds] of Object.entries(groups)) {
      if (tabIds.length > 1) {
        const groupId = await chrome.tabs.group({ tabIds });
        await chrome.tabGroups.update(groupId, { title, collapsed: false });
      }
    }
    return { success: true, message: `已按${groupBy === 'domain' ? '域名' : '标题'}分组` };
  },

  // ---- 书签 ----
  async addBookmark({ title, url, parentId }) {
    const bm = await chrome.bookmarks.create({ title, url, parentId });
    return { success: true, message: `已添加书签: ${title}`, id: bm.id };
  },

  async createBookmarkFolder({ title, parentId }) {
    const folder = await chrome.bookmarks.create({ title, parentId });
    return { success: true, message: `已创建文件夹: ${title}`, id: folder.id };
  },

  async moveBookmark({ id, parentId, index }) {
    const dest = {};
    if (parentId) dest.parentId = parentId;
    if (index !== undefined) dest.index = index;
    await chrome.bookmarks.move(id, dest);
    return { success: true, message: `已移动书签 ${id} 到文件夹 ${parentId}` };
  },

  async batchMoveBookmarks({ moves }) {
    // moves: [{id, parentId}]
    let moved = 0;
    let failed = 0;
    for (const m of moves) {
      try {
        await chrome.bookmarks.move(m.id, { parentId: m.parentId });
        moved++;
      } catch {
        failed++;
      }
    }
    return { success: true, message: `批量移动完成: ${moved} 成功, ${failed} 失败` };
  },

  async removeBookmark({ id }) {
    await chrome.bookmarks.remove(id);
    return { success: true, message: `已删除书签 ${id}` };
  },

  async removeBookmarkFolder({ id }) {
    await chrome.bookmarks.removeTree(id);
    return { success: true, message: `已删除文件夹 ${id} 及其内容` };
  },

  async getBookmarkTree() {
    const tree = await chrome.bookmarks.getTree();
    // 递归扁平化，方便 AI 理解
    const flatten = (nodes, depth = 0) => {
      const result = [];
      for (const node of nodes) {
        result.push({
          id: node.id,
          title: node.title,
          url: node.url || null,
          parentId: node.parentId,
          isFolder: !node.url,
          depth,
          childCount: node.children?.length || 0
        });
        if (node.children) {
          result.push(...flatten(node.children, depth + 1));
        }
      }
      return result;
    };
    return { success: true, data: flatten(tree) };
  },

  async updateBookmark({ id, title, url }) {
    const changes = {};
    if (title) changes.title = title;
    if (url) changes.url = url;
    await chrome.bookmarks.update(id, changes);
    return { success: true, message: `已更新书签 ${id}` };
  },

  async searchBookmarks({ query }) {
    const results = await chrome.bookmarks.search(query);
    return { success: true, data: results.slice(0, 20) };
  },

  // ---- 历史记录 ----
  async searchHistory({ query, maxResults = 20 }) {
    const results = await chrome.history.search({ text: query, maxResults });
    return { success: true, data: results };
  },

  // ---- 页面交互 ----
  async getPageContent({ tabId, maxLinks = 100 }) {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (linkLimit) => {
        const title = document.title;
        const text = document.body.innerText.slice(0, 5000);
        const url = location.href;
        const seen = new Set();
        const links = Array.from(document.querySelectorAll('a[href]'))
          .map((anchor) => ({
            text: (anchor.innerText || anchor.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 200),
            href: anchor.href,
            title: (anchor.getAttribute('title') || '').trim(),
            ariaLabel: (anchor.getAttribute('aria-label') || '').trim(),
          }))
          .filter((link) => {
            if (!link.href || seen.has(link.href)) return false;
            seen.add(link.href);
            return true;
          })
          .slice(0, Math.max(0, Math.min(Number(linkLimit) || 100, 500)));
        return { title, text, url, links };
      },
      args: [maxLinks]
    });
    return { success: true, data: result.result };
  },

  async screenshot(args = {}) {
    // v1.4.4 起支持 filename：传了 filename 自动通过 chrome.downloads 落盘，
    //   不传则返回 base64（AI 在对话里展示不了，得提示用户或转调 download）
    // v1.5.1 起支持 fullPage: true 走 CDP.fullPageScreenshot 拍整个文档（含滚动区）
    // v1.5.2 起 filename 分支统一走 downloadViaBlob（fetch→Blob→ObjectURL），
    //   解决大 data URL 在 MV3 SW 里静默失败的问题，并等 onChanged('complete') 后才回报成功。
    const { filename, saveAs = false, format = 'png', fullPage = false, tabId, quality } = args || {};

    let dataUrl;
    let width;
    let height;

    if (fullPage) {
      const CDP = globalThis.CDPEngine;
      if (!CDP || typeof CDP.fullPageScreenshot !== 'function') {
        return { success: false, message: '整页截图需要 CDPEngine.fullPageScreenshot，当前环境未加载。可退回到不传 fullPage 仅截视口。' };
      }
      let targetTabId = tabId;
      if (targetTabId === undefined || targetTabId === null) {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!active || !active.id) {
          return { success: false, message: '无法定位当前标签页，请显式传入 tabId' };
        }
        targetTabId = active.id;
      }
      const shot = await CDP.fullPageScreenshot(targetTabId, { format, quality });
      if (!shot || !shot.success || !shot.data) {
        return { success: false, message: (shot && shot.message) || '整页截图失败' };
      }
      const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
      dataUrl = shot.data.startsWith('data:') ? shot.data : `data:${mime};base64,${shot.data}`;
      width = shot.width;
      height = shot.height;
    } else {
      dataUrl = await chrome.tabs.captureVisibleTab(null, { format });
    }

    const kindLabel = fullPage
      ? `整页截图${width && height ? ` ${Math.round(width)}×${Math.round(height)}` : ''}`
      : '截图';

    if (filename) {
      const ext = format === 'jpeg' ? '.jpg' : '.png';
      const safeName = /\.(png|jpg|jpeg)$/i.test(filename) ? filename : `${filename}${ext}`;
      const result = await downloadViaBlob({ dataUrl, filename: safeName, saveAs });
      if (!result.success) {
        return {
          success: false,
          data: dataUrl,
          width,
          height,
          message: `保存${kindLabel}失败：${result.message}。base64 已返回，但用户无法直接查看；可再试一次或换一个 filename。`,
        };
      }
      return {
        success: true,
        savedTo: result.savedTo,
        downloadId: result.downloadId,
        sizeBytes: result.sizeBytes,
        width,
        height,
        message: `✅ ${kindLabel}已保存到：${result.savedTo}${result.sizeBytes ? `（${(result.sizeBytes / 1024).toFixed(1)} KB）` : ''}${saveAs ? '（弹出了"另存为"对话框）' : ''}`,
      };
    }
    return {
      success: true,
      data: dataUrl,
      width,
      height,
      message:
        `⚠️ 未保存到磁盘。${kindLabel}仅以 base64 返回，用户在对话里看不见图片。` +
        '若要交付给用户，请再调一次 screenshot 并显式传入 filename（例如 filename: "capture.png"）。',
    };
  },

  // ---- 下载 ----
  async download({ url, dataBase64, mimeType = 'application/octet-stream', filename, saveAs = false } = {}) {
    // 用法一：传 url → http(s) 下载（原行为，不走 blob helper）
    // 用法二：传 dataBase64（可含或不含 `data:` 前缀）→ fetch+Blob+ObjectURL 落盘并等 onChanged
    if (url) {
      const urlError = requireUrlAccess(url, 'BrowserActions.download');
      if (urlError) return urlError;
      try {
        const id = await chrome.downloads.download({ url, filename, saveAs });
        return {
          success: true,
          message: `已下载：${filename || url.slice(0, 80)}${saveAs ? '（弹出"另存为"对话框）' : ''}`,
          downloadId: id,
        };
      } catch (err) {
        return { success: false, message: `下载失败：${err && err.message ? err.message : err}` };
      }
    }

    if (dataBase64) {
      if (!filename) {
        return { success: false, message: 'download(dataBase64) 需要 filename 才能落盘' };
      }
      const dataUrl = dataBase64.startsWith('data:') ? dataBase64 : `data:${mimeType};base64,${dataBase64}`;
      const result = await downloadViaBlob({ dataUrl, filename, saveAs });
      if (!result.success) {
        return { success: false, message: `下载失败：${result.message}` };
      }
      return {
        success: true,
        downloadId: result.downloadId,
        savedTo: result.savedTo,
        sizeBytes: result.sizeBytes,
        message: `✅ 已保存到：${result.savedTo}${result.sizeBytes ? `（${(result.sizeBytes / 1024).toFixed(1)} KB）` : ''}${saveAs ? '（弹出"另存为"对话框）' : ''}`,
      };
    }

    return { success: false, message: 'download 至少需要 url 或 dataBase64 其中一个参数' };
  },

  // ---- 通知 ----
  async notify({ title, message }) {
    return new Promise((resolve) => {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: title || 'AI Browser Agent',
        message: message || ''
      }, (notificationId) => {
        if (chrome.runtime.lastError) {
          console.error('通知发送失败:', chrome.runtime.lastError);
          resolve({ success: false, message: `通知发送失败: ${chrome.runtime.lastError.message}` });
        } else {
          resolve({ success: true, message: '通知已发送', notificationId });
        }
      });
    });
  },

  // ---- 定时提醒 ----
  async setReminder({ name, delayMinutes, message }) {
    // 防御：禁止用户使用系统保留的 alarm 名称（keep-alive、workflow schedule 等），
    // 否则同名 alarm 触发时会走错路由（KeepAliveManager / WorkflowEngine 会拦截掉）。
    const reservedNames = ['__keep_alive__'];
    const reservedPrefixes = ['__sys.', 'wf_schedule_'];
    const requested = typeof name === 'string' ? name : '';
    if (requested && (reservedNames.includes(requested) || reservedPrefixes.some(p => requested.startsWith(p)))) {
      return { success: false, message: `提醒名称 "${requested}" 是系统保留名，请改用其它名字` };
    }

    const reminderName = requested || `reminder_${Date.now()}`;
    const reminderMessage = message || '提醒时间到了';

    // 短时（< 1 分钟）历史走 setTimeout，但 MV3 service worker 30 秒不活跃就会被回收，
    // setTimeout 永远不触发 — 提醒会丢。修复：双轨制
    //   - setTimeout：SW 仍在跑时立即响（精度）
    //   - chrome.alarms：SW 被回收时由 alarm 重新唤起（可靠性）
    //   - 通过 storage 的 fired 标志去重，避免双触发。
    if (delayMinutes < 1) {
      const delayMs = Math.max(delayMinutes * 60 * 1000, 1000);
      const firedKey = `alarm_fired_${reminderName}`;
      const fireOnce = async (source) => {
        const data = await chrome.storage.local.get(firedKey);
        if (data[firedKey]) return;
        await chrome.storage.local.set({ [firedKey]: Date.now() });
        try {
          await chrome.notifications.create({
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: '⏰ AI 提醒',
            message: reminderMessage
          });
          chrome.runtime.sendMessage({ type: 'reminderTriggered', message: reminderMessage }).catch(() => {});
        } catch {}
        // 清掉去重标志（短期已无意义）和 alarm 兜底键
        chrome.storage.local.remove([firedKey, `alarm_${reminderName}`]).catch(() => {});
        chrome.alarms.clear(reminderName).catch(() => {});
      };
      // 1) setTimeout 精度通道
      setTimeout(() => { fireOnce('timeout').catch(() => {}); }, delayMs);
      // 2) alarms 兜底通道：MV3 alarms 会在 SW idle 时唤醒它。
      // 实际触发可能略晚于 delayMs（Chrome 自身有 ~30s 最小颗粒度），
      // 在亚分钟场景下可以接受 — 总比丢失整个提醒强。
      try {
        await chrome.alarms.create(reminderName, { when: Date.now() + delayMs });
        await chrome.storage.local.set({ [`alarm_${reminderName}`]: reminderMessage });
      } catch {}
      const seconds = Math.round(delayMs / 1000);
      return { success: true, message: `已设置提醒: ${seconds} 秒后 — ${reminderMessage}` };
    }

    await chrome.alarms.create(reminderName, { delayInMinutes: delayMinutes });
    await chrome.storage.local.set({ [`alarm_${reminderName}`]: reminderMessage });
    return { success: true, message: `已设置提醒: ${delayMinutes} 分钟后 — ${reminderMessage}` };
  },

  // ---- 窗口管理 ----
  async openWindow({ url, incognito = false }) {
    const urlError = requireUrlAccess(url, 'BrowserActions.openWindow');
    if (urlError) return urlError;
    await chrome.windows.create({ url, incognito });
    return { success: true, message: `已打开${incognito ? '无痕' : '新'}窗口` };
  },

  // ---- 注入自定义 CSS/JS ----
  async injectCSS({ tabId, css }) {
    await chrome.scripting.insertCSS({ target: { tabId }, css });
    return { success: true, message: '已注入 CSS' };
  },

  async injectScript({ tabId, func }) {
    // func 是 LLM 提供的字符串形式的函数体。
    // 历史实现使用 `new Function(func)`，它在 MV3 service worker 里依赖
    // unsafe-eval（CSP 默认禁用），且把 LLM 字符串当代码运行，是高风险点。
    // 这里通过 args 把字符串传到 page world，由目标页执行 — SW 不再 eval，
    // 隔离也更清晰：脚本运行在 tab 的隔离世界，享有 chrome.scripting 默认的同源沙箱。
    if (typeof func !== 'string' || func.length === 0) {
      return { success: false, message: 'injectScript 需要 func 字符串' };
    }
    if (func.length > 50_000) {
      return { success: false, message: 'injectScript 拒绝超过 50KB 的脚本（疑似异常）' };
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        // 在 page world 里 eval；SW 本身不再创建 Function。
        func: (source) => {
          // eslint-disable-next-line no-new-func
          return new Function(source)();
        },
        args: [func],
      });
      return { success: true, message: '已执行脚本' };
    } catch (err) {
      return { success: false, message: `脚本执行失败：${err && err.message ? err.message : err}` };
    }
  }
};

// 工具定义，供 AI function calling 使用
const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'closeTabs',
      description: '关闭匹配指定 URL 模式的标签页',
      parameters: {
        type: 'object',
        properties: { match: { type: 'string', description: 'URL 匹配模式，如 *://*.bilibili.com/*' } },
        required: ['match']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'openTab',
      description: '打开新标签页',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要打开的 URL' },
          active: { type: 'boolean', description: '是否激活该标签页' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'listTabs',
      description: '列出当前所有打开的标签页',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'switchTab',
      description: '切换到指定标签页',
      parameters: {
        type: 'object',
        properties: { tabId: { type: 'number', description: '标签页 ID' } },
        required: ['tabId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'groupTabs',
      description: '将标签页按域名或标题分组',
      parameters: {
        type: 'object',
        properties: {
          groupBy: { type: 'string', enum: ['domain', 'title'], description: '分组方式' },
          tabIds: { type: 'array', items: { type: 'number' }, description: '可选，指定分组的标签页 ID' },
          title: { type: 'string', description: '可选，分组标题' },
          color: { type: 'string', description: '可选，分组颜色 (grey/blue/red/yellow/green/pink/purple/cyan/orange)' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'addBookmark',
      description: '添加书签到指定文件夹',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          url: { type: 'string' },
          parentId: { type: 'string', description: '父文件夹 ID，不填则添加到根目录' }
        },
        required: ['title', 'url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'createBookmarkFolder',
      description: '创建书签文件夹',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '文件夹名称' },
          parentId: { type: 'string', description: '父文件夹 ID，不填则在根目录创建' }
        },
        required: ['title']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'moveBookmark',
      description: '移动单个书签到指定文件夹。如果需要移动多个书签，请使用 batchMoveBookmarks',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要移动的书签 ID' },
          parentId: { type: 'string', description: '目标文件夹 ID' },
          index: { type: 'number', description: '在目标文件夹中的位置（可选）' }
        },
        required: ['id', 'parentId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'batchMoveBookmarks',
      description: '批量移动多个书签到指定文件夹，一次调用完成所有移动操作。优先使用此工具而非多次调用 moveBookmark',
      parameters: {
        type: 'object',
        properties: {
          moves: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '书签 ID' },
                parentId: { type: 'string', description: '目标文件夹 ID' }
              },
              required: ['id', 'parentId']
            },
            description: '移动操作列表，每项包含书签 ID 和目标文件夹 ID'
          }
        },
        required: ['moves']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'removeBookmark',
      description: '删除单个书签',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '书签 ID' } },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'removeBookmarkFolder',
      description: '删除书签文件夹及其所有内容',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '文件夹 ID' } },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'getBookmarkTree',
      description: '获取完整的书签树结构，包含所有文件夹和书签的 ID、标题、URL、层级关系',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'updateBookmark',
      description: '更新书签的标题或 URL',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '书签 ID' },
          title: { type: 'string', description: '新标题' },
          url: { type: 'string', description: '新 URL' }
        },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'searchBookmarks',
      description: '搜索书签',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'searchHistory',
      description: '搜索浏览历史',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          maxResults: { type: 'number' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'getPageContent',
      description: '获取指定标签页已渲染 DOM 的页面内容，并返回正文与链接摘要',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'number' },
          maxLinks: { type: 'number', description: '最多返回多少个已渲染链接，默认 100' }
        },
        required: ['tabId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'screenshot',
      description: '截取当前标签页。默认只拍视口；传 fullPage:true 会通过 CDP 一次性抓取完整文档（长图，含滚动区）。若传 filename（如 "capture.png"），会自动保存到浏览器下载目录；否则仅返回 base64（对话里不可见）。',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: '可选，保存文件名；支持子目录（subdir/a.png），不支持绝对路径或 `..`' },
          saveAs: { type: 'boolean', description: '可选，true 会弹出"另存为"对话框让用户选位置' },
          format: { type: 'string', enum: ['png', 'jpeg'], description: '可选，图片格式，默认 png' },
          fullPage: { type: 'boolean', description: '可选，true 时抓整页长图（包含未滚动到的区域），走 CDP，需要 debugger 权限（已授予）' },
          tabId: { type: 'number', description: '可选，fullPage 时的目标标签页 ID；不传则用当前激活标签页' },
          quality: { type: 'number', description: '可选，仅对 format=jpeg 生效，0-100' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'download',
      description: '下载文件到浏览器下载目录。既可以下载 url，也可以把 base64 数据（例如 screenshot/cdpElementScreenshot 的 data 字段）落盘。注意：扩展只能写入 Chrome 的默认 Downloads 目录，无法写 E:\\、/Users 等绝对路径；若用户需要选位置传 saveAs:true。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'http(s) URL；与 dataBase64 二选一' },
          dataBase64: { type: 'string', description: 'base64 数据（可含或不含 `data:` 前缀）；与 url 二选一' },
          mimeType: { type: 'string', description: '可选，配合 dataBase64，例如 image/png；默认 application/octet-stream' },
          filename: { type: 'string', description: '可选，保存文件名（相对 Downloads 目录，可含子目录）' },
          saveAs: { type: 'boolean', description: '可选，true 会弹出"另存为"对话框' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'notify',
      description: '发送桌面通知',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          message: { type: 'string' }
        },
        required: ['title', 'message']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'setReminder',
      description: '设置定时提醒。支持秒级提醒，如 30 秒后提醒可用 delayMinutes=0.5',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '提醒名称（可选，留空自动生成）' },
          delayMinutes: { type: 'number', description: '延迟分钟数，支持小数（如 0.5 表示 30 秒）' },
          message: { type: 'string', description: '提醒内容' }
        },
        required: ['delayMinutes', 'message']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'openWindow',
      description: '打开新窗口或无痕窗口',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          incognito: { type: 'boolean' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'injectCSS',
      description: '向页面注入自定义 CSS',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'number' },
          css: { type: 'string' }
        },
        required: ['tabId', 'css']
      }
    }
  },
  // ---- 技能管理工具（Markdown 文档式） ----
  {
    type: 'function',
    function: {
      name: 'saveSkill',
      description: `创建或更新一个技能。技能是 Markdown 格式的文档，描述你在特定场景下应遵循的规则、流程或知识。
示例技能内容:
# 整理工作区
当用户要求整理工作区时，执行以下步骤：
1. 关闭所有社交媒体标签页（bilibili, weibo, twitter 等）
2. 将剩余标签页按域名分组
3. 打开用户的待办事项页面
## 注意事项
- 关闭前先确认用户没有未保存的内容
- 如果标签页少于 5 个，跳过分组步骤`,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '技能名称，简洁明了' },
          content: { type: 'string', description: '技能内容，Markdown 格式。描述规则、流程、知识或行为指南' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签关键词，用于自动匹配触发' },
          scope: {
            type: 'string',
            enum: ['always', 'auto', 'manual'],
            description: 'always=每次对话都生效, auto=根据上下文自动匹配, manual=用户显式调用'
          }
        },
        required: ['name', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'updateSkill',
      description: '更新已有技能的内容',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '技能 ID' },
          content: { type: 'string', description: '新的 Markdown 内容' }
        },
        required: ['id', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'listSkills',
      description: '列出所有已保存的技能',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'getSkillDetail',
      description: '获取某个技能的完整内容',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '技能 ID' } },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'toggleSkill',
      description: '启用或禁用某个技能',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '技能 ID' },
          enabled: { type: 'boolean', description: '是否启用' }
        },
        required: ['id', 'enabled']
      }
    }
  }
];

if (typeof globalThis !== 'undefined') {
  globalThis.BrowserActions = BrowserActions;
  globalThis.TOOL_DEFINITIONS = TOOL_DEFINITIONS;
  // 暴露给 ai.js 和 TS dispatcher 里的 cdpElementScreenshot 复用，
  // 避免每处都再写一遍 fetch→blob→ObjectURL。
  globalThis.downloadViaBlob = downloadViaBlob;
}
