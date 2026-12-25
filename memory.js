'use strict';

const store = {
  memories: new Map(),      // key: botId -> array of {key,value,player,category,ts}
  profiles: new Map(),      // key: botId -> Map(playerLower -> profile)
  conversations: new Map()  // key: botId::playerLower -> array of {role,content,ts}
};

function memKey(botId) { return String(botId); }
function convKey(botId, player) { return String(botId) + '::' + String(player || '').toLowerCase(); }

function getMemList(botId) {
  const k = memKey(botId);
  if (!store.memories.has(k)) store.memories.set(k, []);
  return store.memories.get(k);
}

function getProfileMap(botId) {
  const k = memKey(botId);
  if (!store.profiles.has(k)) store.profiles.set(k, new Map());
  return store.profiles.get(k);
}

function getConvList(botId, player) {
  const k = convKey(botId, player);
  if (!store.conversations.has(k)) store.conversations.set(k, []);
  return store.conversations.get(k);
}

module.exports = {
  ready: false, // in-memory fallback; server prints "In-Memory" which is fine

  setMemory(botId, key, value, player = '', category = 'general') {
    const list = getMemList(botId);
    const p = String(player || '').toLowerCase();
    const k = String(key || '');
    const idx = list.findIndex(m => m.key === k && m.player === p);
    const entry = { key: k, value: String(value ?? ''), player: p, category: String(category || 'general'), ts: Date.now() };
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    if (list.length > 200) list.splice(0, list.length - 200);
    return entry;
  },

  deleteMemory(botId, key, player = '') {
    const list = getMemList(botId);
    const p = String(player || '').toLowerCase();
    const k = String(key || '');
    const before = list.length;
    const next = list.filter(m => !(m.key === k && (p === '' || m.player === p)));
    store.memories.set(memKey(botId), next);
    return before !== next.length;
  },

  getAllMemories(botId, limit = 50) {
    const list = getMemList(botId);
    return list.slice(-Math.max(0, limit)).reverse();
  },

  clearMemories(botId) {
    store.memories.set(memKey(botId), []);
  },

  upsertProfile(botId, player, notes, trust) {
    if (!player) return null;
    const map = getProfileMap(botId);
    const k = String(player).toLowerCase();
    const prev = map.get(k) || { player: String(player), notes: '', trust: 0, updated: 0 };
    const next = {
      player: prev.player || String(player),
      notes: notes !== undefined ? String(notes) : prev.notes,
      trust: trust !== undefined ? Math.max(-5, Math.min(5, parseInt(trust) || 0)) : prev.trust,
      updated: Date.now()
    };
    map.set(k, next);
    return next;
  },

  getProfile(botId, player) {
    if (!player) return null;
    const map = getProfileMap(botId);
    return map.get(String(player).toLowerCase()) || null;
  },

  getProfiles(botId, limit = 20) {
    const map = getProfileMap(botId);
    return Array.from(map.values())
      .sort((a, b) => (b.updated || 0) - (a.updated || 0))
      .slice(0, Math.max(0, limit));
  },

  addConversation(botId, player, role, content) {
    const list = getConvList(botId, player);
    list.push({ role: String(role || 'user'), content: String(content || ''), ts: Date.now() });
    if (list.length > 100) list.splice(0, list.length - 100);
  },

  getConversations(botId, player, limit = 10) {
    const list = getConvList(botId, player);
    const n = Math.max(0, parseInt(limit) || 0);
    if (!n) return [];
    return list.slice(-n).map(m => ({ role: m.role, content: m.content }));
  },

  clearConversations(botId, player) {
    if (player === null || player === undefined || player === '') {
      // clear all conversations for this bot
      const prefix = String(botId) + '::';
      for (const k of Array.from(store.conversations.keys())) {
        if (k.startsWith(prefix)) store.conversations.delete(k);
      }
      return;
    }
    store.conversations.delete(convKey(botId, player));
  },

  buildMemoryContext(botId, player, memLimit = 15, convLimit = 10) {
    const parts = [];
    const mems = this.getAllMemories(botId, memLimit)
      .filter(m => !m.player || m.player === String(player || '').toLowerCase())
      .slice(0, memLimit);
    if (mems.length) {
      parts.push('MEMORIES:');
      for (const m of mems.reverse()) parts.push('- ' + (m.player ? '[' + m.player + '] ' : '') + m.key + ': ' + m.value);
    }
    const profile = this.getProfile(botId, player);
    if (profile) {
      parts.push('PROFILE for ' + profile.player + ': trust=' + profile.trust + (profile.notes ? ', notes=' + profile.notes : ''));
    }
    // convLimit is handled by getConversations caller; include a small note only
    return parts.join('\n');
  },

  getStats(botId) {
    const mems = getMemList(botId);
    const profiles = getProfileMap(botId);
    let convCount = 0;
    const prefix = String(botId) + '::';
    for (const [k, v] of store.conversations.entries()) if (k.startsWith(prefix)) convCount += v.length;
    return { memories: mems.length, profiles: profiles.size, conversations: convCount };
  },

  close() { /* no-op for in-memory */ }
};
