// ============================================
// IndexedDB 记忆系统 — 三层记忆架构
// ============================================

const DB_NAME = 'ai_agent_memory';
const DB_VERSION = 7;

let _dbCache = null;

const SENSITIVE_PERSISTENCE_STORES = new Set(['experiences', 'evolution_log', 'snapshots', 'rollback_journal', 'workflow_runs']);

function redactStringValue(value) {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=\-]+/gi, 'Bearer [REDACTED]')
    .replace(/Basic\s+[A-Za-z0-9+/=\-._~]+/gi, 'Basic [REDACTED]')
    .replace(/\b(sk|ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_\-]+\b/gi, '$1_[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_\-]{12,}\b/gi, 'sk-[REDACTED]')
    .replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED JWT]')
    .replace(/((?:api[_-]?key|apikey|x-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret)\s*[=:]\s*)([^\s'"&;]+)/gi, '$1[REDACTED]')
    .replace(/(password\s*[=:]\s*)([^\s'"&]+)/gi, '$1[REDACTED]')
    .replace(/(token\s*[=:]\s*)([^\s'"&]+)/gi, '$1[REDACTED]')
    .replace(/(cookie\s*[:=]\s*)([^\n]+)/gi, '$1[REDACTED]');
}

function isSensitiveKey(key) {
  return /(password|passwd|pwd|token|secret|authorization|cookie|set-cookie|api[-_]?key|apikey|private[-_]?key|client[-_]?secret|access[-_]?token|refresh[-_]?token)/i.test(key);
}

function fallbackRedactSensitiveData(payload, seen = new WeakSet()) {
  if (typeof payload === 'string') return redactStringValue(payload);
  if (!payload || typeof payload !== 'object') return payload;
  if (seen.has(payload)) return '[Circular]';
  seen.add(payload);
  if (Array.isArray(payload)) return payload.map((item) => fallbackRedactSensitiveData(item, seen));
  const result = {};
  for (const [key, value] of Object.entries(payload)) {
    result[key] = isSensitiveKey(key) ? '[REDACTED]' : fallbackRedactSensitiveData(value, seen);
  }
  return result;
}

function redactForPersistence(storeName, data) {
  if (!SENSITIVE_PERSISTENCE_STORES.has(storeName)) return data;
  const runtimeRedactor = globalThis.RuntimeCore?.SecurityPolicy?.redactSensitiveData;
  if (typeof runtimeRedactor === 'function') {
    try {
      return runtimeRedactor(data);
    } catch {}
  }
  return fallbackRedactSensitiveData(data);
}

function openDB() {
  // 检查缓存的连接是否仍然有效
  if (_dbCache) {
    try {
      // 尝试访问 objectStoreNames 来验证连接
      _dbCache.objectStoreNames;
      return Promise.resolve(_dbCache);
    } catch {
      _dbCache = null;
    }
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      const oldVersion = e.oldVersion;

      // 对话记忆：完整聊天历史，按会话分组
      if (!db.objectStoreNames.contains('conversations')) {
        const convStore = db.createObjectStore('conversations', { keyPath: 'id' });
        convStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }

      // 知识记忆：用户偏好、行为模式、学到的知识
      if (!db.objectStoreNames.contains('knowledge')) {
        const knowStore = db.createObjectStore('knowledge', { keyPath: 'id' });
        knowStore.createIndex('category', 'category', { unique: false });
        knowStore.createIndex('importance', 'importance', { unique: false });
      }

      // 技能记忆：Markdown 文档式技能（类似 Claude CLI skill）
      if (oldVersion < 2 && db.objectStoreNames.contains('skills')) {
        // 从 v1 升级：删除旧的 skills store，重建
        db.deleteObjectStore('skills');
      }
      if (!db.objectStoreNames.contains('skills')) {
        const skillStore = db.createObjectStore('skills', { keyPath: 'id' });
        skillStore.createIndex('tags', 'tags', { unique: false, multiEntry: true });
        skillStore.createIndex('enabled', 'enabled', { unique: false });
      }

      // 经验池（EvoAgent MEP）
      if (!db.objectStoreNames.contains('experiences')) {
        const expStore = db.createObjectStore('experiences', { keyPath: 'id' });
        expStore.createIndex('timestamp', 'timestamp', { unique: false });
        expStore.createIndex('outcome', 'outcome', { unique: false });
        expStore.createIndex('intent', 'intent', { unique: false });
      }

      // 进化日志
      if (!db.objectStoreNames.contains('evolution_log')) {
        const evoStore = db.createObjectStore('evolution_log', { keyPath: 'id' });
        evoStore.createIndex('timestamp', 'timestamp', { unique: false });
      }

      // 工作流模板（V4 新增）
      if (oldVersion < 4) {
        if (!db.objectStoreNames.contains('workflows')) {
          const wfStore = db.createObjectStore('workflows', { keyPath: 'id' });
          wfStore.createIndex('name', 'name', { unique: false });
          wfStore.createIndex('createdAt', 'createdAt', { unique: false });
        }
      }

      if (!db.objectStoreNames.contains('workflow_runs')) {
        const runStore = db.createObjectStore('workflow_runs', { keyPath: 'id' });
        runStore.createIndex('createdAt', 'createdAt', { unique: false });
        runStore.createIndex('workflowId', 'workflowId', { unique: false });
        runStore.createIndex('scheduleId', 'scheduleId', { unique: false });
        runStore.createIndex('status', 'status', { unique: false });
      }

      if (oldVersion < 5) {
        if (!db.objectStoreNames.contains('snapshots')) {
          const snapshotStore = db.createObjectStore('snapshots', { keyPath: 'id' });
          snapshotStore.createIndex('type', 'type', { unique: false });
          snapshotStore.createIndex('createdAt', 'createdAt', { unique: false });
          snapshotStore.createIndex('taskId', 'taskId', { unique: false });
          snapshotStore.createIndex('workflowId', 'workflowId', { unique: false });
          snapshotStore.createIndex('rollbackId', 'rollbackId', { unique: false });
        }

        if (!db.objectStoreNames.contains('rollback_journal')) {
          const journalStore = db.createObjectStore('rollback_journal', { keyPath: 'id' });
          journalStore.createIndex('createdAt', 'createdAt', { unique: false });
          journalStore.createIndex('taskId', 'taskId', { unique: false });
          journalStore.createIndex('workflowId', 'workflowId', { unique: false });
          journalStore.createIndex('rollbackId', 'rollbackId', { unique: false });
          journalStore.createIndex('eventType', 'eventType', { unique: false });
        }
      }
    };
    req.onsuccess = () => { _dbCache = req.result; resolve(req.result); };
    req.onerror = () => reject(req.error);
  });
}

// ---- 通用 CRUD ----

async function dbPut(storeName, data) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(redactForPersistence(storeName, data));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function dbGet(storeName, id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGetAll(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getDefaultTimeField(storeName) {
  if (storeName === 'conversations') return 'updatedAt';
  if (storeName === 'snapshots' || storeName === 'rollback_journal' || storeName === 'workflows' || storeName === 'workflow_runs') return 'createdAt';
  return 'timestamp';
}

function sortByTimeDesc(items, field) {
  return [...(items || [])].sort((a, b) => (Number(b?.[field]) || 0) - (Number(a?.[field]) || 0));
}

async function countRecords(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    if (typeof store.count === 'function') {
      const req = store.count();
      req.onsuccess = () => resolve(Number(req.result) || 0);
      req.onerror = () => reject(req.error);
      return;
    }
    const req = store.getAll();
    req.onsuccess = () => resolve((req.result || []).length);
    req.onerror = () => reject(req.error);
  });
}

async function listRecentRecords(storeName, options = {}) {
  const limit = Math.max(0, Number(options.limit) || 50);
  if (limit === 0) return [];
  const offset = Math.max(0, Number(options.offset) || 0);
  const field = options.timestampField || options.indexName || getDefaultTimeField(storeName);
  const indexName = options.indexName || field;
  const before = Number.isFinite(Number(options.before)) ? Number(options.before) : null;
  const db = await openDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const fallback = () => {
      const req = store.getAll();
      req.onsuccess = () => {
        let records = req.result || [];
        if (before !== null) {
          records = records.filter((record) => (Number(record?.[field]) || 0) < before);
        }
        resolve(sortByTimeDesc(records, field).slice(offset, offset + limit));
      };
      req.onerror = () => reject(req.error);
    };

    try {
      if (!indexName || !store.indexNames?.contains(indexName)) {
        fallback();
        return;
      }
      const source = store.index(indexName);
      const range = before !== null ? IDBKeyRange.upperBound(before, true) : null;
      const req = source.openCursor(range, 'prev');
      const records = [];
      let skipped = 0;
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || records.length >= limit) {
          resolve(records);
          return;
        }
        if (skipped < offset) {
          skipped++;
          cursor.continue();
          return;
        }
        records.push(cursor.value);
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    } catch {
      fallback();
    }
  });
}

async function cleanupMemoryStore(storeName, options = {}) {
  const field = options.timestampField || getDefaultTimeField(storeName);
  const maxEntries = Number.isFinite(Number(options.maxEntries)) ? Math.max(0, Number(options.maxEntries)) : null;
  const maxAgeMs = Number.isFinite(Number(options.maxAgeMs)) ? Math.max(0, Number(options.maxAgeMs)) : null;
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const dryRun = options.dryRun === true;
  const all = sortByTimeDesc(await dbGetAll(storeName), field);
  const deleteIds = new Set();

  for (let index = 0; index < all.length; index++) {
    const record = all[index];
    if (!record?.id) continue;
    const timestamp = Number(record?.[field]) || 0;
    if (maxEntries !== null && index >= maxEntries) deleteIds.add(record.id);
    if (maxAgeMs !== null && timestamp > 0 && now - timestamp > maxAgeMs) deleteIds.add(record.id);
  }

  if (!dryRun) {
    for (const id of deleteIds) {
      await dbDelete(storeName, id);
    }
  }

  return {
    storeName,
    total: all.length,
    kept: all.length - deleteIds.size,
    deleted: deleteIds.size,
    dryRun,
  };
}

async function dbDelete(storeName, id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function createId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeIdPart(value, fallback = 'global') {
  const normalized = String(value ?? fallback).trim();
  return (normalized || fallback).replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80);
}

function normalizeMemoryScope(options = {}) {
  const runtimeScope = globalThis.RuntimeCore?.normalizeMemoryScope?.(options.memoryScope || options, options);
  const scope = runtimeScope && typeof runtimeScope === 'object' ? runtimeScope : (options && typeof options === 'object' ? options : {});
  const layer = typeof scope.layer === 'string' && scope.layer
    ? scope.layer
    : ((scope.sessionId || scope.conversationId) ? 'session' : (scope.projectId ? 'project' : 'profile'));

  return {
    layer,
    projectId: scope.projectId ?? null,
    sessionId: scope.sessionId ?? null,
    conversationId: scope.conversationId ?? null,
  };
}

function resolveCapabilityProfile(options = {}) {
  if (globalThis.RuntimeCore?.resolveCapabilityProfile) {
    return globalThis.RuntimeCore.resolveCapabilityProfile(options.capabilityProfile || options.executionContext || options);
  }

  return {
    name: typeof options.capabilityProfile === 'string' && options.capabilityProfile ? options.capabilityProfile : 'interactive',
    memoryLayers: ['profile', 'project', 'session'],
    injectSessionMemory: true,
  };
}

function matchesScopedRecord(record, options = {}) {
  const scope = normalizeMemoryScope(options);
  const layer = record?.layer || 'profile';
  const allowedLayers = Array.isArray(options.allowedLayers) && options.allowedLayers.length > 0 ? options.allowedLayers : null;

  if (allowedLayers && !allowedLayers.includes(layer)) {
    return false;
  }

  if (options.layer && layer !== options.layer) {
    return false;
  }

  if (options.projectId && record?.projectId && record.projectId !== options.projectId) {
    return false;
  }

  if (options.sessionId && record?.sessionId && record.sessionId !== options.sessionId) {
    return false;
  }

  if (options.conversationId && record?.conversationId && record.conversationId !== options.conversationId) {
    return false;
  }

  if (layer === 'project' && scope.projectId && record?.projectId && record.projectId !== scope.projectId) {
    return false;
  }

  if (layer === 'session') {
    if (scope.sessionId && record?.sessionId && record.sessionId !== scope.sessionId) {
      return false;
    }
    if (scope.conversationId && record?.conversationId && record.conversationId !== scope.conversationId) {
      return false;
    }
  }

  return true;
}

function dedupeById(items = []) {
  const seen = new Set();
  const output = [];
  for (const item of items) {
    const id = item?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    output.push(item);
  }
  return output;
}

function tokenizeQuery(query = '') {
  return String(query || '').toLowerCase().split(/\s+/).map((part) => part.trim()).filter((part) => part.length > 1);
}

function computeTextScore(text, tokens = []) {
  const haystack = String(text || '').toLowerCase();
  if (!haystack || tokens.length === 0) return 0;

  let score = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) {
      score += token.length > 3 ? 2 : 1;
    }
  }

  return score;
}

function buildKnowledgeId(category, key, scope) {
  if (scope.layer === 'profile' && !scope.projectId && !scope.sessionId && !scope.conversationId) {
    return `know_${category}_${key}`;
  }

  return `know_${sanitizeIdPart(scope.layer)}_${sanitizeIdPart(scope.projectId, 'global')}_${sanitizeIdPart(scope.sessionId, 'none')}_${sanitizeIdPart(scope.conversationId, 'none')}_${sanitizeIdPart(category)}_${sanitizeIdPart(key)}`;
}

function scoreSkill(skill, query, options = {}) {
  const tokens = tokenizeQuery(query);
  const profile = resolveCapabilityProfile(options);

  if (!skill || !skill.enabled) return 0;
  if (skill.capabilityProfile && skill.capabilityProfile !== profile.name) return 0;
  if (!matchesScopedRecord(skill, options)) return 0;

  let score = Number.isFinite(skill.priority) ? skill.priority : 0;
  score += Math.min(skill.useCount || 0, 20) * 0.1;
  // 渐进曝光：匹配次数累积（不含真正 use）也作弱信号
  score += Math.min(skill.matchCount || 0, 50) * 0.05;

  if (tokens.length > 0) {
    score += computeTextScore(skill.name, tokens) * 3;
    score += computeTextScore((skill.tags || []).join(' '), tokens) * 2;
    score += computeTextScore(String(skill.content || '').slice(0, 400), tokens);
  }

  if (Number.isFinite(skill.lastUsedAt)) {
    const ageHours = (Date.now() - skill.lastUsedAt) / (1000 * 60 * 60);
    score += Math.max(0, 2 - ageHours / 24);
  }

  if (Number.isFinite(skill.lastMatchedAt)) {
    const matchedHours = (Date.now() - skill.lastMatchedAt) / (1000 * 60 * 60);
    score += Math.max(0, 1 - matchedHours / (24 * 7));
  }

  if (Number.isFinite(skill.updatedAt)) {
    const freshnessHours = (Date.now() - skill.updatedAt) / (1000 * 60 * 60);
    score += Math.max(0, 1 - freshnessHours / (24 * 14));
  }

  // 长期闲置的自动学习技能逐步降权（>30 天无匹配且 useCount=0 的 learned 技能）
  if (skill.source === 'learned' && (skill.useCount || 0) === 0) {
    const lastSignal = skill.lastMatchedAt || skill.lastUsedAt || skill.updatedAt || skill.createdAt || 0;
    if (lastSignal > 0) {
      const staleDays = (Date.now() - lastSignal) / (1000 * 60 * 60 * 24);
      if (staleDays > 30) {
        // 每额外 30 天 -0.5，最多扣 2 分
        score -= Math.min(2, ((staleDays - 30) / 30) * 0.5);
      }
    }
  }

  return score;
}

function buildConversationExcerpt(conversation) {
  if (!conversation || !Array.isArray(conversation.messages) || conversation.messages.length === 0) {
    return '';
  }

  return conversation.messages.slice(-3).map((message) => `${message.role}: ${message.content}`).join('\n');
}

// ---- 对话记忆 ----

function createConversation(title = '新对话') {
  return {
    id: `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    title,
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    summary: '' // AI 自动生成的对话摘要，用于长期记忆压缩
  };
}

async function saveMessage(convId, role, content) {
  let conv = await dbGet('conversations', convId);
  if (!conv) {
    conv = createConversation();
    conv.id = convId;
  }
  conv.messages.push({ role, content, timestamp: Date.now() });
  conv.updatedAt = Date.now();
  await dbPut('conversations', conv);
  return conv;
}

async function getRecentConversations(limit = 20) {
  const all = await dbGetAll('conversations');
  return all.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

// ---- 知识记忆 ----

async function saveKnowledge(category, key, value, importance = 5, options = {}) {
  const scope = normalizeMemoryScope(options);
  const id = buildKnowledgeId(category, key, scope);
  const existing = await dbGet('knowledge', id);
  await dbPut('knowledge', {
    id,
    category,
    key,
    value,
    importance,
    accessCount: (existing?.accessCount || 0) + 1,
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now(),
    layer: scope.layer,
    tags: Array.isArray(options.tags) ? [...new Set(options.tags.filter(Boolean))] : (existing?.tags || []),
    source: typeof options.source === 'string' && options.source ? options.source : (existing?.source || 'user'),
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    conversationId: scope.conversationId,
  });
}

async function getKnowledge(category = null, options = {}) {
  const all = await dbGetAll('knowledge');
  return all
    .filter((entry) => (!category || entry.category === category) && matchesScopedRecord(entry, options))
    .sort((a, b) => (b.importance - a.importance) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
}

// ---- 技能记忆（Markdown 文档式，类似 Claude CLI Skill） ----

// Skill 数据结构:
// {
//   id: string,
//   name: string,           // 技能名称
//   content: string,        // Markdown 格式的技能文档（核心）
//   tags: string[],         // 标签，用于匹配和分类
//   scope: 'always' | 'auto' | 'manual',
//     - always: 每次对话都注入（类似全局规则）
//     - auto: AI 根据上下文自动判断是否需要
//     - manual: 用户显式调用
//   enabled: boolean,
//   useCount: number,
//   createdAt: number,
//   updatedAt: number,
//   source: 'user' | 'learned',  // 用户手动创建 or AI 自动学习
// }

async function saveSkill({ name, content, tags = [], scope = 'auto', source = 'user', priority = 0, capabilityProfile = null, layer, projectId = null, sessionId = null, confidence = null, sampleSize = 0, sourcePattern = null } = {}) {
  const scopeInfo = normalizeMemoryScope({ layer, projectId, sessionId });
  const id = `skill_${name.replace(/\s+/g, '_').toLowerCase()}`;
  const existing = await dbGet('skills', id);
  await dbPut('skills', {
    id,
    name,
    content,
    tags: [...new Set((tags || []).filter(Boolean))],
    scope,
    enabled: true,
    useCount: existing?.useCount || 0,
    matchCount: existing?.matchCount || 0,
    source,
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now(),
    lastUsedAt: existing?.lastUsedAt || null,
    lastMatchedAt: existing?.lastMatchedAt || null,
    priority: Number.isFinite(priority) ? priority : (existing?.priority || 0),
    capabilityProfile: typeof capabilityProfile === 'string' && capabilityProfile ? capabilityProfile : (existing?.capabilityProfile || null),
    layer: scopeInfo.layer,
    projectId: scopeInfo.projectId,
    sessionId: scopeInfo.sessionId,
    confidence: Number.isFinite(Number(confidence)) ? Number(confidence) : (existing?.confidence ?? null),
    sampleSize: Number.isFinite(Number(sampleSize)) ? Number(sampleSize) : (existing?.sampleSize || 0),
    sourcePattern: typeof sourcePattern === 'string' && sourcePattern ? sourcePattern : (existing?.sourcePattern || null),
  });
  return id;
}

async function recordSkillMatch(id) {
  const skill = await dbGet('skills', id);
  if (!skill) return null;
  skill.matchCount = (skill.matchCount || 0) + 1;
  skill.lastMatchedAt = Date.now();
  await dbPut('skills', skill);
  return skill;
}

async function updateSkillContent(id, content) {
  const skill = await dbGet('skills', id);
  if (!skill) return null;
  skill.content = content;
  skill.updatedAt = Date.now();
  await dbPut('skills', skill);
  return skill;
}

async function toggleSkill(id, enabled) {
  const skill = await dbGet('skills', id);
  if (!skill) return null;
  skill.enabled = enabled;
  await dbPut('skills', skill);
  return skill;
}

async function incrementSkillUse(id) {
  const skill = await dbGet('skills', id);
  if (!skill) return;
  skill.useCount = (skill.useCount || 0) + 1;
  skill.updatedAt = Date.now();
  skill.lastUsedAt = Date.now();
  await dbPut('skills', skill);
}

async function resolveSkills(query = '', options = {}) {
  const all = await dbGetAll('skills');
  const profile = resolveCapabilityProfile(options);
  const alwaysSkills = all
    .filter((skill) => skill.enabled && skill.scope === 'always' && matchesScopedRecord(skill, {
      ...options,
      allowedLayers: profile.memoryLayers,
      sessionId: profile.injectSessionMemory ? options.sessionId : null,
      conversationId: profile.injectSessionMemory ? options.conversationId : null,
    }))
    .sort((a, b) => ((b.priority || 0) - (a.priority || 0)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));

  const matchedSkills = all
    .filter((skill) => skill.enabled && skill.scope !== 'manual' && skill.scope !== 'always')
    .map((skill) => ({ skill, score: scoreSkill(skill, query, {
      ...options,
      allowedLayers: profile.memoryLayers,
      sessionId: profile.injectSessionMemory ? options.sessionId : null,
      conversationId: profile.injectSessionMemory ? options.conversationId : null,
      capabilityProfile: profile.name,
    }) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, options.limit || 5)
    .map((entry) => entry.skill);

  // 记录 matchCount / lastMatchedAt（静默，不阻塞上下文注入）。显式设 options.recordMatches=false 可禁用。
  if (options.recordMatches !== false) {
    for (const skill of matchedSkills) {
      recordSkillMatch(skill.id).catch(() => {});
    }
  }

  return {
    capabilityProfile: profile.name,
    alwaysSkills,
    matchedSkills,
  };
}

async function getAlwaysSkills(options = {}) {
  const resolved = await resolveSkills('', options);
  return resolved.alwaysSkills;
}

async function matchSkills(query, options = {}) {
  const resolved = await resolveSkills(query, options);
  return resolved.matchedSkills;
}

async function getAllSkills() {
  return dbGetAll('skills');
}

async function getSkill(id) {
  return dbGet('skills', id);
}

async function searchConversations(query, limit = 5) {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];

  const all = await dbGetAll('conversations');
  return all
    .map((conversation) => ({
      conversation,
      score: computeTextScore(`${conversation.title || ''}\n${conversation.summary || ''}\n${buildConversationExcerpt(conversation)}`, tokens),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.conversation);
}

async function searchExperiences(query, options = {}) {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];

  const all = await listRecentRecords('experiences', {
    limit: options.scanLimit || 200,
  });
  return all
    .map((experience) => {
      const actionText = (experience.actions || []).map((action) => `${action.name} ${JSON.stringify(action.params || {})}`).join(' ');
      const score = computeTextScore(`${experience.intent || ''} ${experience.userInput || ''} ${actionText}`, tokens) + (experience.outcome === 'success' ? 1 : 0);
      return { experience, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, options.limit || 5)
    .map((entry) => entry.experience);
}

async function searchSessionMemory(query, options = {}) {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return { conversations: [], experiences: [] };

  const scope = normalizeMemoryScope(options);
  const sessionId = options.sessionId ?? scope.sessionId ?? null;
  const conversationId = options.conversationId ?? scope.conversationId ?? null;

  if (!sessionId && !conversationId) {
    // 没有会话上下文就回退到常规搜索；与 searchMemory 不同的是只返回对话与经验两类。
    const [conversations, experiences] = await Promise.all([
      searchConversations(query, options.limit || 5),
      searchExperiences(query, { ...options, limit: options.limit || 5 }),
    ]);
    return { conversations, experiences };
  }

  const [allConversations, allExperiences] = await Promise.all([
    dbGetAll('conversations'),
    listRecentRecords('experiences', { limit: options.scanLimit || 200 }),
  ]);

  const filterMatch = (record) => {
    if (conversationId && record?.conversationId && record.conversationId !== conversationId) return false;
    if (sessionId && record?.sessionId && record.sessionId !== sessionId) return false;
    // experience 带 context.convId 的情形，若与目标不一致应拒绝
    if (conversationId && record?.context?.convId && record.context.convId !== conversationId) return false;
    // conversation 记录的 id 就是 conversationId
    if (conversationId && record && record.id === conversationId) return true;
    // experience 记录 context.convId 精确匹配
    if (conversationId && record?.context?.convId && record.context.convId === conversationId) return true;
    // 若既没有 conversationId 也没有 sessionId 字段，则保留（通用记录）
    if (!conversationId && !sessionId) return true;
    if (conversationId && !record?.conversationId && !record?.context?.convId) return false;
    if (sessionId && !record?.sessionId) return false;
    return true;
  };

  const conversations = allConversations
    .filter(filterMatch)
    .map((conversation) => ({
      conversation,
      score: computeTextScore(`${conversation.title || ''}\n${conversation.summary || ''}\n${buildConversationExcerpt(conversation)}`, tokens),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, options.limit || 5)
    .map((entry) => entry.conversation);

  const experiences = allExperiences
    .filter(filterMatch)
    .map((experience) => {
      const actionText = (experience.actions || []).map((action) => `${action.name} ${JSON.stringify(action.params || {})}`).join(' ');
      const score = computeTextScore(`${experience.intent || ''} ${experience.userInput || ''} ${actionText}`, tokens) + (experience.outcome === 'success' ? 1 : 0);
      return { experience, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, options.limit || 5)
    .map((entry) => entry.experience);

  return { conversations, experiences };
}

async function searchMemory(query, options = {}) {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];

  const profile = resolveCapabilityProfile(options);
  const [knowledge, conversations, experiences] = await Promise.all([
    getKnowledge(null, { ...options, allowedLayers: profile.memoryLayers }),
    searchConversations(query, options.limit || 5),
    searchExperiences(query, { ...options, limit: options.limit || 5 }),
  ]);

  const results = [];

  for (const item of knowledge) {
    const score = computeTextScore(`${item.category} ${item.key} ${item.value} ${(item.tags || []).join(' ')}`, tokens) + ((item.importance || 0) * 0.2);
    if (score > 0) results.push({ type: 'knowledge', score, data: item });
  }

  for (const item of conversations) {
    const score = computeTextScore(`${item.title || ''} ${item.summary || ''} ${buildConversationExcerpt(item)}`, tokens);
    if (score > 0) results.push({ type: 'conversation', score, data: item });
  }

  for (const item of experiences) {
    const actionText = (item.actions || []).map((action) => `${action.name} ${JSON.stringify(action.params || {})}`).join(' ');
    const score = computeTextScore(`${item.intent || ''} ${item.userInput || ''} ${actionText}`, tokens) + (item.outcome === 'success' ? 1 : 0);
    if (score > 0) results.push({ type: 'experience', score, data: item });
  }

  return results.sort((a, b) => b.score - a.score).slice(0, options.limit || 10);
}

async function saveSnapshot(snapshot = {}) {
  const record = redactForPersistence('snapshots', {
    id: snapshot.id || createId('snapshot'),
    type: snapshot.type || 'memory_context',
    createdAt: snapshot.createdAt || Date.now(),
    frozen: snapshot.frozen !== false,
    scope: snapshot.scope || normalizeMemoryScope(snapshot),
    query: snapshot.query || '',
    knowledge: snapshot.knowledge || [],
    conversations: snapshot.conversations || [],
    experiences: snapshot.experiences || [],
    alwaysSkills: snapshot.alwaysSkills || [],
    matchedSkills: snapshot.matchedSkills || [],
    executionContext: snapshot.executionContext || null,
    taskId: snapshot.taskId || null,
    workflowId: snapshot.workflowId || null,
    rollbackId: snapshot.rollbackId || null,
    state: snapshot.state || null,
    metadata: snapshot.metadata || {},
  });

  await dbPut('snapshots', record);
  return record;
}

async function getSnapshot(id) {
  return dbGet('snapshots', id);
}

async function listSnapshots(filter = {}) {
  const all = await dbGetAll('snapshots');
  return all
    .filter((snapshot) => {
      if (filter.type && snapshot.type !== filter.type) return false;
      if (filter.taskId && snapshot.taskId !== filter.taskId) return false;
      if (filter.workflowId && snapshot.workflowId !== filter.workflowId) return false;
      if (filter.rollbackId && snapshot.rollbackId !== filter.rollbackId) return false;
      return true;
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

async function createRollbackPoint(input = {}) {
  const rollbackId = input.rollbackId || createId('rollback');
  return saveSnapshot({
    ...input,
    id: input.id || rollbackId,
    type: 'rollback_point',
    rollbackId,
    frozen: true,
  });
}

async function appendRollbackJournal(entry = {}) {
  const record = redactForPersistence('rollback_journal', {
    id: entry.id || createId('journal'),
    rollbackId: entry.rollbackId || null,
    snapshotId: entry.snapshotId || null,
    taskId: entry.taskId || null,
    workflowId: entry.workflowId || null,
    eventType: entry.eventType || 'unknown',
    status: entry.status || null,
    details: entry.details || {},
    createdAt: entry.createdAt || Date.now(),
  });

  await dbPut('rollback_journal', record);
  return record;
}

async function listRollbackJournal(filter = {}) {
  const all = await dbGetAll('rollback_journal');
  return all
    .filter((entry) => {
      if (filter.rollbackId && entry.rollbackId !== filter.rollbackId) return false;
      if (filter.snapshotId && entry.snapshotId !== filter.snapshotId) return false;
      if (filter.taskId && entry.taskId !== filter.taskId) return false;
      if (filter.workflowId && entry.workflowId !== filter.workflowId) return false;
      if (filter.eventType && entry.eventType !== filter.eventType) return false;
      return true;
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

async function getContextSnapshot(query = '', options = {}) {
  const profile = resolveCapabilityProfile(options);
  const scope = normalizeMemoryScope(options);
  const searchResults = query
    ? await searchMemory(query, { ...options, allowedLayers: profile.memoryLayers, limit: options.searchLimit || 12 })
    : [];

  const searchedKnowledge = searchResults.filter((entry) => entry.type === 'knowledge').map((entry) => entry.data);
  const searchedConversations = searchResults.filter((entry) => entry.type === 'conversation').map((entry) => entry.data);
  const searchedExperiences = searchResults.filter((entry) => entry.type === 'experience').map((entry) => entry.data);

  const fallbackKnowledge = await getKnowledge(null, { ...options, allowedLayers: profile.memoryLayers });
  const skills = await resolveSkills(query, {
    ...options,
    allowedLayers: profile.memoryLayers,
    capabilityProfile: profile.name,
    sessionId: profile.injectSessionMemory ? scope.sessionId : null,
    conversationId: profile.injectSessionMemory ? scope.conversationId : null,
    limit: options.maxMatchedSkills || 5,
  });

  const snapshot = {
    type: 'memory_context',
    query,
    frozen: true,
    scope,
    knowledge: dedupeById([...searchedKnowledge, ...fallbackKnowledge]).slice(0, options.maxKnowledgeItems || 30),
    conversations: dedupeById(searchedConversations).slice(0, options.maxConversationItems || 3),
    experiences: dedupeById(searchedExperiences).slice(0, options.maxExperienceItems || 5),
    alwaysSkills: (skills.alwaysSkills || []).slice(0, options.maxAlwaysSkills || 5),
    matchedSkills: (skills.matchedSkills || []).slice(0, options.maxMatchedSkills || 5),
    metadata: {
      capabilityProfile: profile.name,
    },
  };

  if (options.persist === false) {
    return {
      id: createId('snapshot'),
      createdAt: Date.now(),
      ...snapshot,
    };
  }

  return saveSnapshot(snapshot);
}

// ============================================
// 内置系统技能（builtin skills）
// ============================================
// 这些技能随扩展一起发货，SW 启动 / onInstalled 时会幂等播种到 IndexedDB。
// 播种策略：
//   - 仅当 skill id 不存在时写入；存在则一字不改（尊重用户的编辑 / 禁用 / 删除）
//   - 用户想去掉：在"记忆 > 技能"面板里删除即可；下次更新不会复活同 id
//   - 内容需要升级时：给 id 加版本后缀（_v2）并把旧版本 id 留在注释里备忘
//   - 标记 source:'system' 让 UI 能区分"内置"vs"用户/学习来的"（如果以后要加徽章）

const BUILTIN_SKILLS = [
  {
    // v1：针对"AI 说截图已保存但下载目录其实是空"这个伪能力硬封堵
    id: 'skill_builtin_screenshot_download_v1',
    name: '截图与下载硬规则',
    scope: 'always',
    tags: ['截图', '长图', '下载', 'screenshot', 'fullPage', 'filename'],
    priority: 100,
    content: `# 截图与下载 · 硬规则（消除伪能力）

## 触发场景
用户提到 截图 / 长图 / 整页 / 完整页面 / 滚动截图 / 把图存下来 / 保存成图片 / 下载这张图 / 另存为 — 都适用。

## 硬规则
1. **一次调用里就保存**：调 \`screenshot\` 或 \`cdpElementScreenshot\` 时直接带上 \`filename\`，不要先拿 base64 再口头说"已保存"。
   - ✅ \`screenshot({ filename: "page.png", fullPage: true })\`
   - ❌ \`screenshot({})\` → 拿到 base64 → 回复"已保存到下载目录"（这是撒谎，文件根本没产生）
2. **长图必加** \`fullPage: true\`。用户说"整页 / 长图 / 完整页面 / 滚动截图"时必传；否则只会抓当前视口那一屏。
3. **只相信 ✅ / ⚠️ 前缀**：
   - message 以 \`✅\` 开头 → 真的落盘了，把工具返回的 \`savedTo\` 字段**原文复述**给用户（Chrome 可能去重改名，如 \`a (1).png\`）
   - message 以 \`⚠️\` 或 \`success: false\` → 没落盘，必须再调一次并补上 filename，不要假装成功
4. **不编造路径**。只能说 \`savedTo\` 里真实返回的内容，不要自己拼"大概在 Downloads 目录下"。

## 参数速查
- \`filename\`：相对 Downloads 目录，支持子目录（\`"screenshots/a.png"\`），**禁止**绝对路径（\`E:\\\\...\`、\`/Users/...\`）
- \`fullPage: true\`：整页长图，走 CDP 一次抓完（含未滚动到的区域）
- \`saveAs: true\`：想让用户选位置 / 存到别的磁盘时用，弹"另存为"对话框
- \`format: 'jpeg'\` + \`quality: 80\`：超长页面体积能减半

## 给用户汇报的模板
- **成功**：已保存到 \`<savedTo 原文>\`（<sizeBytes 换算 KB>，<width>×<height>）。
- **失败**（⚠ 或 success:false）：截图生成了但没落盘：<工具 message 原文>。要不要换个文件名重试，或加 \`saveAs:true\` 让你自己选位置？`,
  },
  {
    // v1：解决"用户让我点 X 菜单/按钮，AI 反而 getPageContent 吞 5K 字符 → 几轮就 context 爆掉"
    id: 'skill_builtin_browser_action_minimalism_v1',
    name: '浏览器操作 · 极简执行原则',
    scope: 'always',
    tags: ['cdpClick', 'cdpQuery', 'getPageContent', 'context', '浏览器自动化', '点击', '输入'],
    priority: 100,
    content: `# 浏览器操作 · 极简执行原则（防止上下文撑爆）

## 触发场景
用户明确指向某个**已知元素**（点 X 菜单、点 X 按钮、在 X 输入框填、跳到 X 标签），而不是问"页面写了啥 / 总结这个页面"。

## 硬规则
1. **绝不先 \`getPageContent\` / \`screenshot\` 来"先看看页面"**
   - 这些一次性返回几千到几万字符，几个回合就把上下文窗口堆满 → API 直接 400
   - 用户已经告诉你目标了（比如"消息通"），**不需要全页扫描**
2. **第一击：直接 \`cdpClick\` / \`cdpType\` 用最稳的 selector**
   - 优先级：用户给的 selector > \`aria-label\` > 文本匹配 > 结构化 selector > id/class
   - 例：\`cdpClick({ selector: 'a[title="消息通"]' })\` 或 \`cdpClick({ selector: 'text=消息通' })\`
3. **第二击：失败再用 \`cdpQuery\` 探候选**
   - 限制 \`maxResults: 5\`，只看 \`tag/text/aria-label/href\`，**不要**回带 outerHTML
   - 看到候选后选最像目标的那个，再 \`cdpClick\`
4. **第三击：还不行就停手问用户**
   - 诚实说"在这个页面没找到 X，可能是 (a) 菜单还没展开 (b) 名字不一样 (c) 元素在 iframe 里"
   - 让用户截图发给你，**不要**自己再瞎摸索
5. **\`getPageContent\` 仅限"问页面内容"类任务**
   - 用户问：总结这页 / 提取要点 / 这页讲了啥 → 用
   - 用户要操作（点、填、跳） → **禁用**
6. **"打算做" ≠ "已经做"**
   - 必须看到工具返回 \`success: true\` 才能说完成
   - 没看到就说"已发送点击指令，等页面响应"，**不要**自己宣布胜利

## 反例（真实撞墙过）
- ❌ 用户："点千牛左边那个'消息通'"
- ❌ AI：先 \`getPageContent\` 吃 5000 字 → \`cdpQuery\` 翻几十个节点 → 还在探索 → context 撑到 10 万字 → 400 报错
- ✅ 应该：\`cdpClick({ selector: 'a[title*="消息通"]' })\` 或 \`cdpClick({ selector: 'text=消息通' })\` → 看 success → 一句话回报

## 汇报模板
- 成功：已点击 X（selector: \`...\`）
- 候选多个：找到 N 个像"X"的元素，选了第 K 个（selector: \`...\`），需要换吗？
- 失败：在当前页面没找到 X。可能：(a)... (b)... (c)...。能截一张图给我看吗？`,
  },
];

/**
 * 幂等播种内置技能。
 * @returns {Promise<{seeded: string[], kept: string[], failed: string[]}>}
 *   seeded = 本次新写入的 id；kept = 已存在原样保留；failed = 写入时抛错的
 */
async function ensureBuiltinSkills() {
  const result = { seeded: [], kept: [], failed: [] };
  for (const tpl of BUILTIN_SKILLS) {
    try {
      const existing = await dbGet('skills', tpl.id);
      if (existing) {
        result.kept.push(tpl.id);
        continue;
      }
      const now = Date.now();
      await dbPut('skills', {
        id: tpl.id,
        name: tpl.name,
        content: tpl.content,
        tags: [...new Set((tpl.tags || []).filter(Boolean))],
        scope: tpl.scope || 'auto',
        source: 'system',
        enabled: true,
        useCount: 0,
        matchCount: 0,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: null,
        lastMatchedAt: null,
        priority: typeof tpl.priority === 'number' ? tpl.priority : 0,
        capabilityProfile: null,
        // layer: 'profile' → 对所有 capability profile 的 memoryLayers 默认值都可见
        layer: 'profile',
        projectId: null,
        sessionId: null,
      });
      result.seeded.push(tpl.id);
    } catch (err) {
      // 播种失败不应阻塞扩展启动，打日志就好
      if (typeof console !== 'undefined') {
        console.warn('[MemoryDB] ensureBuiltinSkill failed:', tpl.id, err);
      }
      result.failed.push(tpl.id);
    }
  }
  return result;
}

// 导出供其他模块使用
if (typeof globalThis !== 'undefined') {
  globalThis.MemoryDB = {
    saveMessage, getRecentConversations, createConversation,
    saveKnowledge, getKnowledge,
    saveSkill, updateSkillContent, toggleSkill, incrementSkillUse, recordSkillMatch,
    getAlwaysSkills, matchSkills, resolveSkills, getAllSkills, getSkill,
    searchConversations, searchExperiences, searchMemory, searchSessionMemory, getContextSnapshot,
    saveSnapshot, getSnapshot, listSnapshots,
    createRollbackPoint, appendRollbackJournal, listRollbackJournal,
    countRecords, listRecentRecords, cleanupMemoryStore,
    dbGet, dbPut, dbDelete, dbGetAll,
    ensureBuiltinSkills, BUILTIN_SKILLS,
  };
}
