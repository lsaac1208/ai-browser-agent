// ============================================
// Scraper Module — 结构化数据提取
// ============================================

const ScraperModule = {
  /**
   * 提取 HTML 表格为对象数组（表头作为 key）
   * @param {number} tabId - 目标标签页 ID
   * @param {{ selector: string }} options - CSS 选择器
   * @returns {{ success: boolean, data: object[] }}
   */
  async extractTable(tabId, { selector } = {}) {
    try {
      if (!selector) {
        return { success: false, data: [], message: '需要提供 selector' };
      }

      const result = await CDPEngine.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `(function() {
          const table = document.querySelector(${JSON.stringify(selector)});
          if (!table) return { found: false, data: [] };

          const rows = Array.from(table.querySelectorAll('tr'));
          if (rows.length === 0) return { found: true, data: [] };

          // 从 thead 或第一行获取表头
          let headers = [];
          const thead = table.querySelector('thead');
          if (thead) {
            const headerCells = thead.querySelectorAll('th, td');
            headers = Array.from(headerCells).map(c => c.textContent.trim());
          }
          if (headers.length === 0) {
            const firstRow = rows[0];
            headers = Array.from(firstRow.querySelectorAll('th, td')).map(c => c.textContent.trim());
          }

          // 确定数据行的起始索引
          let dataStartIndex = 0;
          if (thead) {
            // 如果有 thead，数据行是 tbody 中的行
            const tbodyRows = Array.from(table.querySelectorAll('tbody tr'));
            if (tbodyRows.length > 0) {
              return {
                found: true,
                data: tbodyRows.map(row => {
                  const cells = Array.from(row.querySelectorAll('td, th'));
                  const obj = {};
                  headers.forEach((h, i) => {
                    obj[h] = cells[i] ? cells[i].textContent.trim() : '';
                  });
                  return obj;
                })
              };
            }
            // thead 存在但没有 tbody，跳过 thead 中的行
            const theadRowCount = thead.querySelectorAll('tr').length;
            dataStartIndex = theadRowCount;
          } else {
            // 没有 thead，第一行作为表头，从第二行开始
            dataStartIndex = 1;
          }

          const data = [];
          for (let i = dataStartIndex; i < rows.length; i++) {
            const cells = Array.from(rows[i].querySelectorAll('td, th'));
            const obj = {};
            headers.forEach((h, idx) => {
              obj[h] = cells[idx] ? cells[idx].textContent.trim() : '';
            });
            data.push(obj);
          }

          return { found: true, data: data };
        })()`,
        returnByValue: true
      });

      const value = result && result.result && result.result.value;
      if (!value || !value.found) {
        return { success: false, data: [], message: '表格未找到: ' + selector };
      }

      return { success: true, data: value.data };
    } catch (err) {
      return { success: false, data: [], message: '提取表格失败: ' + err.message };
    }
  },

  /**
   * 提取列表项为字符串数组
   * @param {number} tabId - 目标标签页 ID
   * @param {{ selector: string }} options - CSS 选择器（ul/ol）
   * @returns {{ success: boolean, data: string[] }}
   */
  async extractList(tabId, { selector } = {}) {
    try {
      if (!selector) {
        return { success: false, data: [], message: '需要提供 selector' };
      }

      const result = await CDPEngine.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `(function() {
          const list = document.querySelector(${JSON.stringify(selector)});
          if (!list) return { found: false, data: [] };
          const items = Array.from(list.querySelectorAll('li'));
          return { found: true, data: items.map(li => li.textContent.trim()) };
        })()`,
        returnByValue: true
      });

      const value = result && result.result && result.result.value;
      if (!value || !value.found) {
        return { success: false, data: [], message: '列表未找到: ' + selector };
      }

      return { success: true, data: value.data };
    } catch (err) {
      return { success: false, data: [], message: '提取列表失败: ' + err.message };
    }
  },

  async extractLinks(tabId, { selector = 'a[href]', keyword = '', textIncludes = '', hrefIncludes = '', limit = 100, timeout = 5000, pollInterval = 250 } = {}) {
    try {
      const result = await CDPEngine.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `(async function() {
          const selector = ${JSON.stringify(selector || 'a[href]')};
          const keyword = String(${JSON.stringify(keyword || '')}).toLowerCase();
          const textIncludes = String(${JSON.stringify(textIncludes || '')}).toLowerCase();
          const hrefIncludes = String(${JSON.stringify(hrefIncludes || '')}).toLowerCase();
          const limit = Math.max(0, Math.min(Number(${JSON.stringify(limit)}) || 100, 500));
          const timeout = Math.max(0, Math.min(Number(${JSON.stringify(timeout)}) || 5000, 30000));
          const pollInterval = Math.max(50, Math.min(Number(${JSON.stringify(pollInterval)}) || 250, 2000));
          const started = Date.now();
          const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
          const normalize = (value) => String(value || '').trim().replace(/\\s+/g, ' ');
          const collect = () => {
            try {
              const selected = Array.from(document.querySelectorAll(selector));
              const anchors = [];
              for (const el of selected) {
                if (el.matches && el.matches('a[href]')) {
                  anchors.push(el);
                } else if (el.querySelectorAll) {
                  anchors.push(...Array.from(el.querySelectorAll('a[href]')));
                }
              }
              const seen = new Set();
              const links = [];
              for (const anchor of anchors) {
                const text = normalize(anchor.innerText || anchor.textContent);
                const href = anchor.href || anchor.getAttribute('href') || '';
                const title = normalize(anchor.getAttribute('title'));
                const ariaLabel = normalize(anchor.getAttribute('aria-label'));
                const searchable = [text, href, title, ariaLabel].join(' ').toLowerCase();
                if (!href || seen.has(href)) continue;
                if (keyword && !searchable.includes(keyword)) continue;
                if (textIncludes && !text.toLowerCase().includes(textIncludes)) continue;
                if (hrefIncludes && !href.toLowerCase().includes(hrefIncludes)) continue;
                seen.add(href);
                links.push({ text: text.slice(0, 200), href, title, ariaLabel });
              }
              return { found: links.length > 0, data: links.slice(0, limit) };
            } catch (err) {
              return { found: false, data: [], error: err && err.message ? err.message : String(err) };
            }
          };
          let current = collect();
          while (!current.found && !current.error && Date.now() - started < timeout) {
            await sleep(pollInterval);
            current = collect();
          }
          return current;
        })()`,
        awaitPromise: true,
        returnByValue: true
      });

      const value = result && result.result && result.result.value;
      if (!value) {
        return { success: false, data: [], message: '提取链接失败' };
      }
      if (value.error) {
        return { success: false, data: [], message: '提取链接失败: ' + value.error };
      }
      return {
        success: true,
        data: value.data || [],
        message: value.found ? `已提取 ${value.data.length} 个链接` : '未找到匹配链接'
      };
    } catch (err) {
      return { success: false, data: [], message: '提取链接失败: ' + err.message };
    }
  },

  /**
   * 按 schema 提取结构化数据
   * Schema 格式: { fields: [{ name, selector, attribute? }] }
   * 对每个 field，查询 selector 并获取指定 attribute 或 textContent
   * @param {number} tabId - 目标标签页 ID
   * @param {{ schema: { fields: Array<{ name: string, selector: string, attribute?: string }> } }} options
   * @returns {{ success: boolean, data: object }}
   */
  async extractStructured(tabId, { schema } = {}) {
    try {
      if (!schema || !schema.fields || !Array.isArray(schema.fields)) {
        return { success: false, data: {}, message: '需要提供有效的 schema（包含 fields 数组）' };
      }

      const result = await CDPEngine.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `(function() {
          const fields = ${JSON.stringify(schema.fields)};
          const data = {};
          for (const field of fields) {
            const el = document.querySelector(field.selector);
            if (el) {
              data[field.name] = field.attribute
                ? el.getAttribute(field.attribute)
                : el.textContent.trim();
            } else {
              data[field.name] = null;
            }
          }
          return data;
        })()`,
        returnByValue: true
      });

      const value = result && result.result && result.result.value;
      if (!value) {
        return { success: false, data: {}, message: '提取结构化数据失败' };
      }

      return { success: true, data: value };
    } catch (err) {
      return { success: false, data: {}, message: '提取结构化数据失败: ' + err.message };
    }
  },

  /**
   * 内部方法：将对象数组转为 CSV 字符串
   * 使用第一个对象的 key 作为表头行，正确转义逗号、引号和换行符
   * @param {object[]} data - 对象数组
   * @returns {string} CSV 字符串
   */
  _toCSV(data) {
    if (!Array.isArray(data) || data.length === 0) {
      return '';
    }

    const headers = Object.keys(data[0]);

    const escapeCell = (value) => {
      const str = value == null ? '' : String(value);
      if (str.includes(',') || str.includes('"') || str.includes('\n')) {
        return '"' + str.replace(/"/g, '""') + '"';
      }
      return str;
    };

    const headerRow = headers.map(escapeCell).join(',');
    const rows = data.map(obj =>
      headers.map(h => escapeCell(obj[h])).join(',')
    );

    return [headerRow, ...rows].join('\n');
  },

  /**
   * 导出数据为 JSON 文件
   * @param {any} data - 要导出的数据
   * @param {{ filename?: string }} options
   * @returns {{ success: boolean, message: string }}
   */
  async exportJSON(data, { filename } = {}) {
    try {
      const jsonStr = JSON.stringify(data, null, 2);
      const url = 'data:application/json;charset=utf-8,' + encodeURIComponent(jsonStr);
      await chrome.downloads.download({
        url,
        filename: filename || 'export.json',
        saveAs: false
      });
      return { success: true, message: '已导出 JSON 文件: ' + (filename || 'export.json') };
    } catch (err) {
      return { success: false, message: '导出 JSON 失败: ' + err.message };
    }
  },

  /**
   * 导出数据为 CSV 文件
   * @param {object[]} data - 对象数组
   * @param {{ filename?: string }} options
   * @returns {{ success: boolean, message: string }}
   */
  async exportCSV(data, { filename } = {}) {
    try {
      const csvStr = this._toCSV(data);
      // 添加 UTF-8 BOM（\uFEFF），确保 Excel 正确识别编码，避免中文乱码
      const url = 'data:text/csv;charset=utf-8,' + encodeURIComponent('\uFEFF' + csvStr);
      await chrome.downloads.download({
        url,
        filename: filename || 'export.csv',
        saveAs: false
      });
      return { success: true, message: '已导出 CSV 文件: ' + (filename || 'export.csv') };
    } catch (err) {
      return { success: false, message: '导出 CSV 失败: ' + err.message };
    }
  }
};

if (typeof globalThis !== 'undefined') {
  globalThis.ScraperModule = ScraperModule;
}
