/**
 * Multi-Agent System — Agent Configuration Management
 * 管理 Planner / Navigator / Validator 智能体的配置
 */

const AgentSystem = {
  // 默认智能体配置
  configs: {
    planner: {
      systemPrompt: '你是一个任务规划智能体。你的职责是将用户的复杂请求分解为有序的子任务列表。每个子任务应包含明确的目标和预期结果。以 JSON 格式返回任务计划。',
      model: null,
      apiBase: null,
      apiKey: null
    },
    navigator: {
      systemPrompt: '你是一个网页导航智能体。你的职责是根据给定的子任务，选择并执行适当的浏览器操作（点击、输入、滚动、导航等）来完成任务目标。',
      model: null,
      apiBase: null,
      apiKey: null
    },
    validator: {
      systemPrompt: '你是一个验证智能体。你的职责是检查操作执行后的页面状态，判断操作是否成功达到了预期结果。以 JSON 格式返回验证结果：{ "valid": true/false, "reason": "判断理由" }',
      model: null,
      apiBase: null,
      apiKey: null
    }
  },

  /**
   * 从 chrome.storage.local 加载配置，与默认配置合并
   * 确保新增字段始终存在
   */
  async loadConfigs() {
    try {
      const result = await chrome.storage.local.get('agent_configs');
      const stored = result.agent_configs;
      if (stored && typeof stored === 'object') {
        for (const role of ['planner', 'navigator', 'validator']) {
          if (stored[role] && typeof stored[role] === 'object') {
            this.configs[role] = {
              ...this.configs[role],
              ...stored[role],
              // 始终保留默认 systemPrompt（不从存储覆盖）
              systemPrompt: this.configs[role].systemPrompt
            };
          }
        }
      }
    } catch (err) {
      console.error('加载智能体配置失败:', err);
    }
  },

  /**
   * 内部方法：调用指定角色的 AI 智能体
   * 优先使用角色专属配置（model/apiBase/apiKey），否则回退到 globalThis.ai
   * 支持 Anthropic 和 OpenAI 两种 API 格式
   * @param {string} role - 角色名称 (planner/navigator/validator)
   * @param {Array<{role: string, content: string}>} messages - 对话消息
   * @returns {Promise<string>} AI 返回的文本
   */
  async _callAgent(role, messages) {
    const config = this.configs[role];
    if (!config) {
      throw new Error(`未知的智能体角色: ${role}`);
    }

    const systemPrompt = config.systemPrompt;

    // 确定使用角色专属配置还是全局 AI 配置
    const hasOwnConfig = config.apiBase && config.apiKey && config.model;
    const aiEngine = globalThis.ai;

    let apiBase, apiKey, model, apiFormat;

    if (hasOwnConfig) {
      apiBase = config.apiBase;
      apiKey = config.apiKey;
      model = config.model;
      // 根据 apiBase 推断格式，默认 openai
      apiFormat = apiBase.includes('anthropic') ? 'anthropic' : 'openai';
    } else if (aiEngine) {
      apiBase = aiEngine.apiBase;
      apiKey = aiEngine.apiKey;
      model = aiEngine.model;
      apiFormat = aiEngine.apiFormat || 'openai';
    } else {
      throw new Error('未配置 AI 引擎：角色无专属配置且 globalThis.ai 不可用');
    }

    let resp;
    if (apiFormat === 'anthropic') {
      resp = await fetch(`${apiBase}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          system: systemPrompt,
          messages
        })
      });
      const data = await resp.json();
      return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    } else {
      // OpenAI 格式：system prompt 作为第一条消息
      const allMessages = [
        { role: 'system', content: systemPrompt },
        ...messages
      ];
      resp = await fetch(`${apiBase}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          messages: allMessages
        })
      });
      const data = await resp.json();
      return data.choices?.[0]?.message?.content || '';
    }
  },

  /**
   * Planner：将用户复杂请求分解为有序子任务列表
   * @param {string} userRequest - 用户请求
   * @param {object} [context] - 可选上下文（当前页面信息等）
   * @returns {Promise<{ steps: TaskStep[] }>}
   */
  async plan(userRequest, context) {
    let messageContent = `请将以下用户请求分解为有序的子任务列表：\n\n${userRequest}`;
    if (context) {
      messageContent += `\n\n当前上下文：${JSON.stringify(context)}`;
    }
    messageContent += '\n\n请以 JSON 格式返回：{ "steps": [{ "id": "step_1", "description": "步骤描述", "expectedOutcome": "预期结果" }] }';

    const messages = [{ role: 'user', content: messageContent }];

    try {
      const responseText = await this._callAgent('planner', messages);

      // 尝试解析 JSON 响应
      try {
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (Array.isArray(parsed.steps) && parsed.steps.length > 0) {
            const steps = parsed.steps.map((s, i) => ({
              id: s.id || `step_${i + 1}`,
              description: s.description || '',
              expectedOutcome: s.expectedOutcome || '',
              status: 'pending',
              retryCount: 0,
              result: null
            }));
            return { steps };
          }
        }
      } catch (parseErr) {
        // JSON 解析失败，回退到单步骤
      }

      // 回退：将原始请求作为单个步骤
      return {
        steps: [{
          id: 'step_1',
          description: userRequest,
          expectedOutcome: '完成用户请求',
          status: 'pending',
          retryCount: 0,
          result: null
        }]
      };
    } catch (err) {
      // AI 调用失败，回退到单步骤
      return {
        steps: [{
          id: 'step_1',
          description: userRequest,
          expectedOutcome: '完成用户请求',
          status: 'pending',
          retryCount: 0,
          result: null
        }]
      };
    }
  },

  /**
   * Navigator：根据子任务选择并执行浏览器操作
   * @param {object} step - TaskStep 对象
   * @param {object} [context] - 可选上下文（可用工具列表、页面状态等）
   * @returns {Promise<{ result: string, actions: string[] }>}
   */
  async executeStep(step, context) {
    let messageContent = `请执行以下子任务：\n\n任务描述：${step.description}\n预期结果：${step.expectedOutcome || '无'}`;
    if (context) {
      messageContent += `\n\n可用上下文：${JSON.stringify(context)}`;
    }
    messageContent += '\n\n请描述你将执行的操作，并列出需要调用的工具/命令。';

    const messages = [{ role: 'user', content: messageContent }];

    try {
      const responseText = await this._callAgent('navigator', messages);

      // 尝试从响应中提取 actions 列表
      let actions = [];
      try {
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (Array.isArray(parsed.actions)) {
            actions = parsed.actions;
          }
        }
      } catch (parseErr) {
        // 无法解析 JSON，actions 保持为空数组
      }

      return { result: responseText, actions };
    } catch (err) {
      return { result: `执行失败: ${err.message}`, actions: [] };
    }
  },

  /**
   * Validator：验证步骤执行结果
   * 如果提供截图，使用 VisionModule 进行视觉验证；否则使用文本验证
   * @param {object} step - TaskStep 对象
   * @param {string} result - 步骤执行结果
   * @param {string} [screenshotBase64] - 可选截图 base64 数据
   * @returns {Promise<{ valid: boolean, reason: string }>}
   */
  async validate(step, result, screenshotBase64) {
    // 如果提供了截图，优先使用 VisionModule 进行视觉验证
    if (screenshotBase64) {
      try {
        const visionModule = globalThis.VisionModule;
        if (visionModule) {
          return await visionModule.verifyAction(screenshotBase64, step.expectedOutcome);
        }
      } catch (err) {
        // VisionModule 调用失败，回退到文本验证
      }
    }

    // 文本验证：调用 Validator 智能体
    const messageContent =
      `请验证以下操作步骤的执行结果：\n\n` +
      `步骤描述：${step.description}\n` +
      `预期结果：${step.expectedOutcome || '无'}\n` +
      `实际结果：${result}\n\n` +
      '请以 JSON 格式返回验证结果：{ "valid": true/false, "reason": "判断理由" }';

    const messages = [{ role: 'user', content: messageContent }];

    try {
      const responseText = await this._callAgent('validator', messages);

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

      // 回退：从文本推断
      const lowerText = responseText.toLowerCase();
      const isValid = lowerText.includes('成功') || lowerText.includes('符合') ||
                      lowerText.includes('valid') || lowerText.includes('true');
      return { valid: isValid, reason: responseText };
    } catch (err) {
      return { valid: false, reason: `验证失败: ${err.message}` };
    }
  },

  /**
   * 保存配置到 chrome.storage.local
   * 只持久化 model/apiBase/apiKey 字段（不保存 systemPrompt）
   */
  async saveConfigs(configs) {
    try {
      const toSave = {};
      for (const role of ['planner', 'navigator', 'validator']) {
        if (configs[role] && typeof configs[role] === 'object') {
          toSave[role] = {
            model: configs[role].model ?? null,
            apiBase: configs[role].apiBase ?? null,
            apiKey: configs[role].apiKey ?? null
          };
          // 同步更新内存中的配置
          this.configs[role] = {
            ...this.configs[role],
            model: toSave[role].model,
            apiBase: toSave[role].apiBase,
            apiKey: toSave[role].apiKey
          };
        }
      }
      await chrome.storage.local.set({ agent_configs: toSave });
    } catch (err) {
      console.error('保存智能体配置失败:', err);
    }
  }
};

globalThis.AgentSystem = AgentSystem;
