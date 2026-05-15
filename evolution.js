// ============================================
// 自进化引擎 — 基于 EvoAgent 思路
// 闭环: 规划 → 执行 → 验证 → 反思 → 进化
// ============================================

// ---- 经验池（Multimodal Experience Pool） ----
// 每次交互都记录为一条经验，包含完整的上下文和结果

const EVO_MEMORY_LIMITS = {
  maxExperiences: 1000,
  maxEvolutionLogs: 200,
  experienceRetentionDays: 90,
  evolutionLogRetentionDays: 180,
  experienceSearchScanLimit: 200,
  evolutionStatsScanLimit: 500,
};

async function readRecentMemoryRecords(storeName, limit, timestampField = 'timestamp') {
  const memoryDB = globalThis.MemoryDB;
  if (memoryDB?.listRecentRecords) {
    return await memoryDB.listRecentRecords(storeName, { limit, timestampField, indexName: timestampField });
  }
  const all = await memoryDB.dbGetAll(storeName);
  return [...(all || [])]
    .sort((a, b) => (Number(b?.[timestampField]) || 0) - (Number(a?.[timestampField]) || 0))
    .slice(0, limit);
}

async function countMemoryRecords(storeName, fallback) {
  const memoryDB = globalThis.MemoryDB;
  if (memoryDB?.countRecords) {
    return await memoryDB.countRecords(storeName);
  }
  if (Array.isArray(fallback)) return fallback.length;
  const all = await memoryDB.dbGetAll(storeName);
  return (all || []).length;
}

function cleanupBoundedStore(storeName, maxEntries, retentionDays) {
  const memoryDB = globalThis.MemoryDB;
  if (!memoryDB?.cleanupMemoryStore) return;
  const maxAgeMs = Math.max(0, retentionDays) * 24 * 60 * 60 * 1000;
  memoryDB.cleanupMemoryStore(storeName, { maxEntries, maxAgeMs }).catch(() => {});
}

function buildLearnedSkillId(name) {
  return `skill_${name.replace(/\s+/g, '_').toLowerCase()}`;
}

function buildSourcePattern(type, pattern) {
  if (type === 'failure_pattern') {
    return `failure:${pattern.action || 'unknown'}:${Object.keys(pattern.commonParams || {}).sort().join(',')}`;
  }
  return `success:${pattern.intent || 'unknown'}:${(pattern.sequence || []).join('>')}`;
}

function buildPatternConfidence(pattern) {
  return Math.min(0.95, Math.max(0.5, 0.45 + Math.min(pattern.count || 0, 10) * 0.05));
}

async function ensureLearnedSkill(type, input) {
  const memoryDB = globalThis.MemoryDB;
  const skillId = buildLearnedSkillId(input.name);
  const existing = memoryDB?.getSkill
    ? await memoryDB.getSkill(skillId)
    : (memoryDB?.dbGet ? await memoryDB.dbGet('skills', skillId) : null);
  const sourcePattern = buildSourcePattern(type, input.pattern);
  const confidence = buildPatternConfidence(input.pattern);
  const sampleSize = input.pattern.count || 0;

  if (existing) {
    return {
      type: `${type}_reused`,
      skillId,
      pattern: input.pattern,
      reused: true,
      confidence: existing.confidence ?? confidence,
      sampleSize: existing.sampleSize || sampleSize,
      sourcePattern: existing.sourcePattern || sourcePattern,
    };
  }

  const savedId = await memoryDB.saveSkill({
    name: input.name,
    content: input.content,
    tags: input.tags,
    scope: 'auto',
    source: 'learned',
    confidence,
    sampleSize,
    sourcePattern,
  });

  return {
    type,
    skillId: savedId,
    pattern: input.pattern,
    reused: false,
    confidence,
    sampleSize,
    sourcePattern,
  };
}

const EvoEngine = {

  // 记录一次完整的交互经验
  async recordExperience(experience) {
    // experience: {
    //   id, timestamp,
    //   userInput,          // 用户原始输入
    //   intent,             // AI 理解的意图
    //   plan: [],           // 子任务分解 [{subtask, status}]
    //   actions: [],        // 执行的动作序列 [{name, params, result, duration}]
    //   outcome,            // 最终结果: 'success' | 'partial' | 'failure'
    //   userFeedback,       // 用户反馈（如果有）: 'positive' | 'negative' | null
    //   context: {},        // 执行时的上下文（当前标签页、时间等）
    //   skillsUsed: [],     // 使用了哪些技能
    //   knowledgeUsed: [],  // 使用了哪些知识
    // }
    const exp = {
      ...experience,
      id: experience.id || `exp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: experience.timestamp || Date.now()
    };
    await globalThis.MemoryDB.dbPut('experiences', exp);
    cleanupBoundedStore('experiences', EVO_MEMORY_LIMITS.maxExperiences, EVO_MEMORY_LIMITS.experienceRetentionDays);
    return exp;
  },

  // 获取与当前任务相关的历史经验
  async findRelevantExperiences(query, limit = 10) {
    const all = await readRecentMemoryRecords('experiences', Math.max(limit * 20, EVO_MEMORY_LIMITS.experienceSearchScanLimit));
    if (!all || all.length === 0) return [];

    const q = query.toLowerCase();
    const scored = all.map(exp => {
      let score = 0;

      // 意图相似度（简单关键词匹配）
      if (exp.intent && q.includes(exp.intent.toLowerCase())) score += 3;
      if (exp.userInput) {
        const words = q.split(/\s+/);
        const expWords = exp.userInput.toLowerCase().split(/\s+/);
        const overlap = words.filter(w => w.length > 1 && expWords.some(ew => ew.includes(w) || w.includes(ew)));
        score += overlap.length * 0.5;
      }

      // 成功经验加分
      if (exp.outcome === 'success') score += 2;
      if (exp.userFeedback === 'positive') score += 3;
      if (exp.userFeedback === 'negative') score -= 2;

      // 时间衰减：越新的经验越相关
      const ageHours = (Date.now() - exp.timestamp) / (1000 * 60 * 60);
      score *= Math.exp(-ageHours / (24 * 30)); // 30 天半衰期

      return { exp, score };
    });

    return scored
      .filter(s => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(s => s.exp);
  },

  // ---- 自反思（Reflector）— 从经验中提炼进化 ----

  // 定期反思：分析最近的经验，提炼模式，进化技能
  async reflect() {
    const experiences = await readRecentMemoryRecords('experiences', 30);
    if (!experiences || experiences.length < 5) return null; // 经验不足，暂不反思

    const recent = experiences.slice(0, 30);

    const stats = this.analyzeExperiences(recent);
    const evolutions = [];

    // 1. 发现重复失败模式 → 生成避坑技能
    if (stats.failurePatterns.length > 0) {
      for (const pattern of stats.failurePatterns) {
        const evolution = await ensureLearnedSkill('failure_pattern', {
          name: `避坑: ${pattern.description}`,
          content: this.generateFailureAvoidanceSkill(pattern),
          tags: pattern.tags,
          pattern,
        });
        evolutions.push(evolution);
      }
    }

    // 2. 发现高频成功模式 → 强化为标准流程技能
    if (stats.successPatterns.length > 0) {
      for (const pattern of stats.successPatterns) {
        const evolution = await ensureLearnedSkill('success_pattern', {
          name: `最佳实践: ${pattern.description}`,
          content: this.generateBestPracticeSkill(pattern),
          tags: pattern.tags,
          pattern,
        });
        evolutions.push(evolution);
      }
    }

    // 3. 评估现有技能效果 → 淘汰低效技能
    const skillEvals = await this.evaluateSkills(recent);
    for (const evalResult of skillEvals) {
      if (evalResult.shouldDisable) {
        await globalThis.MemoryDB.toggleSkill(evalResult.skillId, false);
        evolutions.push({ type: 'skill_disabled', ...evalResult });
      }
    }

    // 4. 记录进化事件
    if (evolutions.length > 0) {
      await globalThis.MemoryDB.dbPut('evolution_log', {
        id: `evo_${Date.now()}`,
        timestamp: Date.now(),
        evolutions,
        experienceCount: recent.length,
        stats
      });
      cleanupBoundedStore('evolution_log', EVO_MEMORY_LIMITS.maxEvolutionLogs, EVO_MEMORY_LIMITS.evolutionLogRetentionDays);
    }

    return { evolutions, stats };
  },

  // 分析经验，提取模式
  analyzeExperiences(experiences) {
    const actionFreq = {};    // 动作频率
    const failureActions = {}; // 失败时的动作
    const successActions = {}; // 成功时的动作
    const intentFreq = {};    // 意图频率

    for (const exp of experiences) {
      // 统计意图
      if (exp.intent) {
        intentFreq[exp.intent] = (intentFreq[exp.intent] || 0) + 1;
      }

      // 统计动作
      if (exp.actions) {
        for (const action of exp.actions) {
          actionFreq[action.name] = (actionFreq[action.name] || 0) + 1;

          const bucket = exp.outcome === 'success' ? successActions : failureActions;
          if (!bucket[action.name]) bucket[action.name] = [];
          bucket[action.name].push({
            params: action.params,
            result: action.result,
            intent: exp.intent
          });
        }
      }
    }

    // 提取失败模式：同一动作反复失败
    const failurePatterns = [];
    for (const [action, instances] of Object.entries(failureActions)) {
      if (instances.length >= 2) {
        const commonParams = this.findCommonParams(instances.map(i => i.params));
        failurePatterns.push({
          action,
          count: instances.length,
          description: `${action} 操作多次失败`,
          commonParams,
          tags: [action, ...Object.keys(commonParams)]
        });
      }
    }

    // 提取成功模式：同一意图反复成功的动作序列
    const successPatterns = [];
    const intentGroups = {};
    for (const exp of experiences.filter(e => e.outcome === 'success')) {
      if (!exp.intent) continue;
      if (!intentGroups[exp.intent]) intentGroups[exp.intent] = [];
      intentGroups[exp.intent].push(exp.actions?.map(a => a.name) || []);
    }

    for (const [intent, actionSeqs] of Object.entries(intentGroups)) {
      if (actionSeqs.length >= 2) {
        const commonSeq = this.findCommonSequence(actionSeqs);
        if (commonSeq.length > 0) {
          successPatterns.push({
            intent,
            count: actionSeqs.length,
            description: `${intent} 的标准流程`,
            sequence: commonSeq,
            tags: [intent, ...commonSeq]
          });
        }
      }
    }

    return {
      totalExperiences: experiences.length,
      successRate: experiences.filter(e => e.outcome === 'success').length / experiences.length,
      failurePatterns,
      successPatterns,
      topActions: Object.entries(actionFreq).sort((a, b) => b[1] - a[1]).slice(0, 10),
      topIntents: Object.entries(intentFreq).sort((a, b) => b[1] - a[1]).slice(0, 10)
    };
  },

  // 辅助：找出参数中的共同部分
  findCommonParams(paramsList) {
    if (paramsList.length === 0) return {};
    const common = {};
    const first = paramsList[0] || {};
    for (const key of Object.keys(first)) {
      const values = paramsList.map(p => p?.[key]).filter(Boolean);
      if (values.length === paramsList.length && new Set(values).size === 1) {
        common[key] = values[0];
      }
    }
    return common;
  },

  // 辅助：找出动作序列中的共同子序列
  findCommonSequence(sequences) {
    if (sequences.length === 0) return [];
    let common = sequences[0];
    for (let i = 1; i < sequences.length; i++) {
      common = common.filter(action => sequences[i].includes(action));
    }
    return common;
  },

  // 生成避坑技能的 Markdown 内容
  generateFailureAvoidanceSkill(pattern) {
    return `# 避坑指南: ${pattern.description}

## 问题描述
在执行 \`${pattern.action}\` 操作时，已经出现 ${pattern.count} 次失败。

## 常见失败参数
${Object.entries(pattern.commonParams).map(([k, v]) => `- ${k}: ${v}`).join('\n') || '- 暂无明确的共同参数'}

## 建议
- 执行 \`${pattern.action}\` 前，先确认前置条件是否满足
- 如果参数不确定，先向用户确认
- 考虑是否有替代方案

## 来源
此技能由 AI 从 ${pattern.count} 次失败经验中自动提炼。
`;
  },

  // 生成最佳实践技能的 Markdown 内容
  generateBestPracticeSkill(pattern) {
    return `# 最佳实践: ${pattern.description}

## 适用场景
当用户的意图是「${pattern.intent}」时，使用此流程。

## 推荐步骤
${pattern.sequence.map((action, i) => `${i + 1}. 执行 \`${action}\``).join('\n')}

## 统计
此流程已成功执行 ${pattern.count} 次。

## 来源
此技能由 AI 从成功经验中自动提炼。
`;
  },

  // 评估现有技能的效果
  async evaluateSkills(recentExperiences) {
    const skills = await globalThis.MemoryDB.getAllSkills();
    const results = [];

    for (const skill of skills) {
      if (!skill.enabled || skill.source !== 'learned') continue;

      // 检查技能被使用后的成功率
      const relatedExps = recentExperiences.filter(
        exp => exp.skillsUsed && exp.skillsUsed.includes(skill.id)
      );

      if (relatedExps.length >= 3) {
        const successRate = relatedExps.filter(e => e.outcome === 'success').length / relatedExps.length;
        if (successRate < 0.3) {
          results.push({
            skillId: skill.id,
            skillName: skill.name,
            successRate,
            sampleSize: relatedExps.length,
            shouldDisable: true,
            reason: `成功率仅 ${(successRate * 100).toFixed(0)}%（${relatedExps.length} 次使用）`
          });
        }
      }

      // 检查长期未使用的 learned 技能
      const agedays = (Date.now() - skill.updatedAt) / (1000 * 60 * 60 * 24);
      if (skill.useCount === 0 && agedays > 14) {
        results.push({
          skillId: skill.id,
          skillName: skill.name,
          shouldDisable: true,
          reason: `创建 ${Math.floor(agedays)} 天，从未被使用`
        });
      }
    }

    return results;
  },

  // ---- 进化统计面板数据 ----

  async getEvolutionStats() {
    const experiences = await readRecentMemoryRecords('experiences', EVO_MEMORY_LIMITS.evolutionStatsScanLimit);
    const totalExperiences = await countMemoryRecords('experiences', experiences);
    const evoLogs = await readRecentMemoryRecords('evolution_log', 10);
    const totalEvolutions = await countMemoryRecords('evolution_log', evoLogs);
    const skills = await globalThis.MemoryDB.getAllSkills();

    if (!experiences || experiences.length === 0) {
      return {
        totalExperiences: 0,
        successRate: 0,
        totalEvolutions: 0,
        learnedSkills: 0,
        activeSkills: 0,
        disabledSkills: 0,
        recentEvolutions: [],
        topActions: [],
        experienceTimeline: []
      };
    }

    const recent30 = experiences
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 30);

    const stats = this.analyzeExperiences(recent30);

    // 按天聚合经验时间线
    const timeline = {};
    for (const exp of experiences) {
      const day = new Date(exp.timestamp).toISOString().slice(0, 10);
      if (!timeline[day]) timeline[day] = { success: 0, failure: 0, total: 0 };
      timeline[day].total++;
      if (exp.outcome === 'success') timeline[day].success++;
      else timeline[day].failure++;
    }

    return {
      totalExperiences,
      successRate: stats.successRate,
      totalEvolutions,
      learnedSkills: skills.filter(s => s.source === 'learned').length,
      activeSkills: skills.filter(s => s.enabled).length,
      disabledSkills: skills.filter(s => !s.enabled).length,
      recentEvolutions: evoLogs || [],
      topActions: stats.topActions,
      experienceTimeline: Object.entries(timeline)
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(-14) // 最近 14 天
    };
  }
};

if (typeof globalThis !== 'undefined') {
  globalThis.EvoEngine = EvoEngine;
}
