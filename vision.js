// ============================================
// Vision Module — 视觉感知模块
// ============================================

const VisionModule = {
  /**
   * 构建 Anthropic 格式的多模态消息（包含 image + text content block）
   * @param {string} base64Data - base64 编码的图片数据
   * @param {string} textPrompt - 文本提示
   * @returns {{ role: string, content: Array<object> }}
   */
  buildImageMessage(base64Data, textPrompt) {
    return {
      role: 'user',
      content: [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: base64Data
          }
        },
        {
          type: 'text',
          text: textPrompt
        }
      ]
    };
  },

  /**
   * 内部方法：调用 AI API 进行视觉分析
   * 懒引用 globalThis.ai（background.js 中创建的 AIEngine 实例）
   * @param {string} screenshotBase64 - base64 截图数据
   * @param {string} prompt - 分析提示
   * @returns {Promise<string>} AI 返回的文本
   */
  async _callAI(screenshotBase64, prompt) {
    const aiEngine = globalThis.ai;
    if (!aiEngine) {
      throw new Error('AI 引擎未初始化，请确保 AIEngine 已加载');
    }

    await aiEngine.loadConfig();

    const imageMessage = this.buildImageMessage(screenshotBase64, prompt);

    if (aiEngine.apiFormat === 'anthropic') {
      const resp = await fetch(`${aiEngine.apiBase}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': aiEngine.apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: aiEngine.model,
          max_tokens: 1024,
          messages: [imageMessage]
        })
      });
      const data = await resp.json();
      return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    } else {
      // OpenAI 格式：将 image block 转为 OpenAI vision 格式
      const resp = await fetch(`${aiEngine.apiBase}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${aiEngine.apiKey}`
        },
        body: JSON.stringify({
          model: aiEngine.model,
          max_tokens: 1024,
          messages: [{
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: { url: `data:image/png;base64,${screenshotBase64}` }
              },
              { type: 'text', text: prompt }
            ]
          }]
        })
      });
      const data = await resp.json();
      return data.choices?.[0]?.message?.content || '';
    }
  },

  /**
   * 分析截图：将截图发送给视觉模型，返回描述和元素列表
   * @param {string} screenshotBase64 - base64 截图数据
   * @param {string} prompt - 分析提示（如"描述页面内容"）
   * @returns {Promise<{ description: string, elements: object[] }>}
   */
  async analyzeScreenshot(screenshotBase64, prompt) {
    const analysisPrompt = prompt ||
      '请分析这张网页截图，描述页面的主要内容和布局。列出你能识别的主要 UI 元素（按钮、输入框、链接等），以 JSON 格式返回：{ "description": "页面描述", "elements": [{ "type": "元素类型", "text": "元素文本", "location": "大致位置" }] }';

    try {
      const responseText = await this._callAI(screenshotBase64, analysisPrompt);

      // 尝试从响应中解析 JSON
      try {
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          return {
            description: parsed.description || responseText,
            elements: Array.isArray(parsed.elements) ? parsed.elements : []
          };
        }
      } catch (parseErr) {
        // JSON 解析失败，返回原始文本作为描述
      }

      return { description: responseText, elements: [] };
    } catch (err) {
      return { description: `分析失败: ${err.message}`, elements: [] };
    }
  },

  /**
   * 验证操作结果：截图是否符合预期
   * @param {string} screenshotBase64 - 操作后的截图
   * @param {string} expectedOutcome - 预期结果描述
   * @returns {Promise<{ valid: boolean, reason: string }>}
   */
  async verifyAction(screenshotBase64, expectedOutcome) {
    const verificationPrompt =
      `请验证这张截图是否符合以下预期结果：\n\n预期：${expectedOutcome}\n\n` +
      '请以 JSON 格式回答：{ "valid": true/false, "reason": "判断理由" }';

    try {
      const responseText = await this._callAI(screenshotBase64, verificationPrompt);

      // 尝试解析 JSON 响应
      try {
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          return {
            valid: !!parsed.valid,
            reason: parsed.reason || ''
          };
        }
      } catch (parseErr) {
        // JSON 解析失败
      }

      // 回退：从文本中推断结果
      const lowerText = responseText.toLowerCase();
      const isValid = lowerText.includes('符合') || lowerText.includes('valid') ||
                      lowerText.includes('true') || lowerText.includes('成功');
      return { valid: isValid, reason: responseText };
    } catch (err) {
      return { valid: false, reason: `验证失败: ${err.message}` };
    }
  }
};

globalThis.VisionModule = VisionModule;
