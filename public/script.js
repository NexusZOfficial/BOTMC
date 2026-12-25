'use strict';

const socket = io();
const $ = id => document.getElementById(id);
const _escEl = document.createElement('div');
function esc(t) { if (!t) return ''; _escEl.textContent = t; return _escEl.innerHTML; }

// ─── STATE ───────────────────────────────────────────────────────────────────

let leaders = [], leaderCfg = {}, inv = null, selSlot = null, dragSlot = null;
let activeBotId = null, lastViewedBotId = null, botList = [], cmdMode = false, activeTab = 'chat';
let queueBots = [], autoConfigs = [], autoSelectedBot = null, webhookEnabled = false;
const sysMsgStore = {};
let _rq = false;
let botAliases = {}, botAutoJoin = new Set(), botAutoAssign = {}, groups = {};
let autoSaveEnabled = false, loadedConfigName = '', _autoSaveTimer = null, _autoSaveFlashTimer = null;
let multiSelectedBots = new Set();
let aiEnabled = false, aiBotId = null, aiAccessMode = 'public', aiProviderStatus = {};
let spamGroups = [{ name:'Default', texts:[] }], activeSpamGroup = 0, spamCooldown = 1500, spamStatuses = {};
let pvpStatuses = {};
let aiMemories = [], aiProfiles = [];
let chatAutomations = [], blacklistedPlayers = [], blockedMessages = [];

// ─── RENDER QUEUE ─────────────────────────────────────────────────────────────

function queueRender() {
  if (_rq) return;
  _rq = true;
  requestAnimationFrame(() => { _rq = false; renderBots(); updateUI(); updateBC(); });
}

document.addEventListener('contextmenu', e => e.preventDefault());
initInv();

// ─── GROUP ID ────────────────────────────────────────────────────────────────

function getNextGroupId() {
  const used = new Set();
  for (const gk in groups) used.add(groups[gk].id);
  let seq = 0;
  while (seq < 702) {
    let id;
    if (seq < 26) id = String.fromCharCode(97 + seq);
    else { const c = Math.floor((seq-26)/26)+1; id = String.fromCharCode(97+((seq-26)%26))+c; }
    if (!used.has(id)) return id;
    seq++;
  }
  return 'x' + Date.now();
}

// ─── DROPDOWNS ───────────────────────────────────────────────────────────────

$('connectToggle').onclick = () => {
  $('connectBody').classList.toggle('hidden');
  $('connectArrow').textContent = $('connectBody').classList.contains('hidden') ? '▶' : '▼';
};
$('botsToggle').onclick = () => {
  $('botsBody').classList.toggle('hidden');
  $('botsArrow').textContent = $('botsBody').classList.contains('hidden') ? '▶' : '▼';
};
$('defaultsToggle').onclick = () => {
  $('defaultsBody').classList.toggle('hidden');
  $('defaultsArrow').textContent = $('defaultsBody').classList.contains('hidden') ? '▶' : '▼';
};

// ─── BOT CREATE ──────────────────────────────────────────────────────────────

$('btnAdd1').onclick = () => socket.emit('bot:create', {
  username: $('botName').value.trim() || 'ShadowBot',
  host: $('serverIP').value.trim(), port: $('serverPort').value.trim(), version: $('mcVersion').value
});
$('btnBatch').onclick = () => socket.emit('bot:createBatch', {
  baseName: $('batchName').value.trim() || 'Bot',
  from: $('batchFrom').value, to: $('batchTo').value,
  host: $('serverIP').value.trim(), port: $('serverPort').value.trim(), version: $('mcVersion').value
});
$('btnJoinAll').onclick = () => socket.emit('bot:joinAll');
$('btnLeaveAll').onclick = () => socket.emit('bot:leaveAll');
$('btnRemoveAll').onclick = () => { if (confirm('Remove all bots?')) socket.emit('bot:removeAll'); };
$('btnKill').onclick = () => socket.emit('bot:kill');
$('btnStopQueue').onclick = () => socket.emit('bot:stopQueue');
$('btnBotJoin').onclick = () => {
  if (activeBotId) socket.emit('bot:reconnect', { id: activeBotId, host: $('serverIP').value.trim(), port: $('serverPort').value.trim(), version: $('mcVersion').value });
};
$('btnBotLeave').onclick = () => { if (activeBotId) socket.emit('bot:disconnect', activeBotId); };
$('btnBotRemove').onclick = () => {
  if (activeBotId) { socket.emit('bot:remove', activeBotId); activeBotId = null; updateBC(); updateCmdPlaceholder(); }
};
$('btnQueueSelected').onclick = () => { multiSelectedBots.forEach(bid => socket.emit('bot:addToQueue', bid)); };

// ─── SETTINGS ────────────────────────────────────────────────────────────────

['setJoinDelay','setCmdDelay','setGuardRadius','setSpamBypass','setViewDist'].forEach(id => {
  $(id).onchange = () => { saveSettings(); triggerAutoSave(); };
});
$('setGuardCenter').onchange = () => { saveSettings(); triggerAutoSave(); };
['setAggro','setCircleR','setLineSpacing','setTakeoverR','setSTSPerRow','setShieldPerRow'].forEach(id => {
  $(id).onchange = () => { saveArmy(); triggerAutoSave(); };
});

function saveSettings() {
  socket.emit('settings:update', {
    joinDelay: parseFloat($('setJoinDelay').value) * 1000,
    commandDelay: parseFloat($('setCmdDelay').value) * 1000,
    guardRadius: parseInt($('setGuardRadius').value),
    guardCenter: $('setGuardCenter').value,
    spamBypass: parseInt($('setSpamBypass').value),
    viewDistance: parseInt($('setViewDist').value)
  });
}

function saveArmy() {
  socket.emit('armySettings:update', {
    guardRadius: parseFloat($('setGuardRadius').value),
    aggroRadius: parseFloat($('setAggro').value),
    circleRadius: parseFloat($('setCircleR').value),
    lineSpacing: parseFloat($('setLineSpacing').value),
    takeoverRadius: parseFloat($('setTakeoverR').value),
    shoulderPerRow: parseInt($('setSTSPerRow').value),
    shieldPerRow: parseInt($('setShieldPerRow').value)
  });
}

function updateBC() {
  const c = $('botControls');
  if (activeBotId) {
    const b = botList.find(x => x.id === activeBotId);
    c.style.display = 'block';
    $('selBotName').textContent = b ? '#' + b.id + ' ' + b.name : '#' + activeBotId;
    $('btnBotJoin').disabled = b ? b.connected : false;
    $('btnBotLeave').disabled = b ? !b.connected : true;
  } else c.style.display = 'none';
}

function getStatsBotId() { return activeBotId || lastViewedBotId || null; }

// ─── AUTO SAVE ───────────────────────────────────────────────────────────────

$('autoSavePill').onclick = () => {
  if (!autoSaveEnabled && !loadedConfigName) { alert('Load a config first to enable auto-save.'); return; }
  autoSaveEnabled = !autoSaveEnabled;
  updateAutoSavePill();
};

function updateAutoSavePill() {
  const pill = $('autoSavePill');
  if (autoSaveEnabled) {
    pill.classList.add('on');
    $('autoSaveTxt').textContent = 'Auto-save: ' + (loadedConfigName || 'ON');
  } else {
    pill.classList.remove('on');
    pill.classList.remove('flash');
    $('autoSaveTxt').textContent = 'Auto-save';
  }
}

function triggerAutoSave() {
  if (!autoSaveEnabled || !loadedConfigName) return;
  if (_autoSaveTimer) clearTimeout(_autoSaveTimer);
  _autoSaveTimer = setTimeout(() => { _autoSaveTimer = null; performAutoSave(); }, 1500);
}

function performAutoSave() {
  if (!autoSaveEnabled || !loadedConfigName) return;
  const config = buildConfigObject(loadedConfigName);
  const configs = JSON.parse(localStorage.getItem('sb3configs') || '[]');
  const idx = configs.findIndex(c => c.name === loadedConfigName);
  if (idx >= 0) configs[idx] = config; else configs.push(config);
  localStorage.setItem('sb3configs', JSON.stringify(configs));
  const pill = $('autoSavePill');
  pill.classList.add('flash');
  if (_autoSaveFlashTimer) clearTimeout(_autoSaveFlashTimer);
  _autoSaveFlashTimer = setTimeout(() => pill.classList.remove('flash'), 2000);
}

function buildConfigObject(name) {
  return {
    name,
    botName: $('botName').value, serverIP: $('serverIP').value, serverPort: $('serverPort').value,
    mcVersion: $('mcVersion').value, batchName: $('batchName').value,
    batchFrom: $('batchFrom').value, batchTo: $('batchTo').value,
    joinDelay: $('setJoinDelay').value, cmdDelay: $('setCmdDelay').value,
    guardRadius: $('setGuardRadius').value, guardCenter: $('setGuardCenter').value,
    spamBypass: $('setSpamBypass').value, viewDist: $('setViewDist').value,
    aggro: $('setAggro').value, circleR: $('setCircleR').value,
    lineSpacing: $('setLineSpacing').value, takeoverR: $('setTakeoverR').value,
    stsPerRow: $('setSTSPerRow').value, shieldPerRow: $('setShieldPerRow').value,
    webhookUrl: $('webhookUrlInput').value, webhookEnabled,
    leaders: leaders.slice(),
    leaderConfigs: JSON.parse(JSON.stringify(leaderCfg)),
    bots: botList.map(b => ({ name: b.name, host: $('serverIP').value, port: $('serverPort').value, version: $('mcVersion').value })),
    botAliases: JSON.parse(JSON.stringify(botAliases)),
    botAutoJoin: Array.from(botAutoJoin),
    botAutoAssign: JSON.parse(JSON.stringify(botAutoAssign)),
    groups: JSON.parse(JSON.stringify(groups)),
    autoSteps: autoConfigs.map(c => ({ id: c.id, name: c.name, steps: c.steps || [] })),
    aiEnabled, aiBotId, aiAccessMode,
    aiPrompt: $('aiPrompt').value, aiRules: $('aiRules').value, aiInfo: $('aiInfo').value,
    aiDelay: $('aiDelay').value, aiMaxLen: $('aiMaxLen').value,
    aiCooldown: $('aiCooldown').value, aiMemory: $('aiMemory').value,
    spamGroups: JSON.parse(JSON.stringify(spamGroups)),
    spamCooldown: parseInt($('spamCooldownInput').value) || 1500,
    chatAutomations: JSON.parse(JSON.stringify(chatAutomations)),
    blacklistedPlayers: blacklistedPlayers.slice(),
    blockedMessages: JSON.parse(JSON.stringify(blockedMessages))
  };
}

// ─── LEADERS ─────────────────────────────────────────────────────────────────

$('btnAddLeader').onclick = addL;
$('leaderInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); addL(); } };

function addL() {
  const n = $('leaderInput').value.trim();
  if (n) { socket.emit('leader:add', n); $('leaderInput').value = ''; triggerAutoSave(); }
}

function renderLeaders() {
  $('leaderCount').textContent = leaders.length;
  $('leaderList').innerHTML = leaders.map(l =>
    '<div class="tag"><span>' + esc(l) + '</span><span class="x" data-n="' + esc(l) + '">×</span></div>'
  ).join('');
  $('leaderList').querySelectorAll('.x').forEach(x => {
    x.onclick = () => { socket.emit('leader:remove', x.dataset.n); triggerAutoSave(); };
  });
}

$('btnLeaderPopup').onclick = () => { $('leaderOverlay').classList.add('show'); renderLeaderMgr(); };
$('btnLeaderClose').onclick = () => $('leaderOverlay').classList.remove('show');
$('leaderOverlay').onclick = e => { if (e.target === $('leaderOverlay')) $('leaderOverlay').classList.remove('show'); };

function renderLeaderMgr() {
  const el = $('leaderManager'), keys = Object.keys(leaderCfg);
  if (!keys.length) { el.innerHTML = '<div class="nil">No leaders</div>'; return; }
  el.innerHTML = keys.map(key => {
    const cfg = leaderCfg[key];
    const bn = botList.map(b =>
      '<label class="cb-label"><input type="checkbox" class="ldr-bot-cb" data-key="' + key + '" data-bid="' + b.id + '" ' +
      (cfg.assignedBots && cfg.assignedBots.indexOf(b.id) !== -1 ? 'checked' : '') + '> #' + b.id + ' ' + esc(b.name) + '</label>'
    ).join('');
    const gn = Object.keys(groups).map(gk => {
      const g = groups[gk];
      return '<label class="cb-label"><input type="checkbox" class="ldr-grp-cb" data-key="' + key + '" data-gk="' + gk + '" ' +
        (g.leader === key ? 'checked' : '') + '> [' + esc(g.id) + '] ' + esc(g.name) + '</label>';
    }).join('');
    return '<div class="ldr-card"><div class="ldr-card-h">' + esc(cfg.name) + '</div><div class="ldr-card-b">' +
      '<div class="row"><div class="f1"><label>Prefix</label><input class="ldr-prefix" data-key="' + key + '" value="' + esc(cfg.prefix||'#') + '"></div>' +
      '<div class="f1"><label>Debug</label><select class="ldr-debug" data-key="' + key + '"><option value="0" ' + (!cfg.debug?'selected':'') + '>OFF</option><option value="1" ' + (cfg.debug?'selected':'') + '>ON</option></select></div></div>' +
      '<label>Assigned Bots</label><div class="ldr-bots">' + (bn||'<span class="nil">No bots</span>') + '</div>' +
      (gn ? '<label>Assigned Groups</label><div class="ldr-bots">' + gn + '</div>' : '') +
      '</div></div>';
  }).join('');
  el.querySelectorAll('.ldr-prefix').forEach(inp => {
    inp.onchange = () => { socket.emit('leader:update', { key: inp.dataset.key, prefix: inp.value||'#' }); triggerAutoSave(); };
  });
  el.querySelectorAll('.ldr-debug').forEach(sel => {
    sel.onchange = () => { socket.emit('leader:update', { key: sel.dataset.key, debug: sel.value==='1' }); triggerAutoSave(); };
  });
  el.querySelectorAll('.ldr-bot-cb').forEach(cb => {
    cb.onchange = () => {
      const key = cb.dataset.key, checks = el.querySelectorAll('.ldr-bot-cb[data-key="' + key + '"]'), assigned = [];
      checks.forEach(c => { if (c.checked) assigned.push(parseInt(c.dataset.bid)); });
      socket.emit('leader:update', { key, assignedBots: assigned }); triggerAutoSave();
    };
  });
  el.querySelectorAll('.ldr-grp-cb').forEach(cb => {
    cb.onchange = () => {
      const lk = cb.dataset.key, gk = cb.dataset.gk;
      if (cb.checked) groups[gk].leader = lk;
      else if (groups[gk].leader === lk) groups[gk].leader = '';
      syncGroupsToServer(); triggerAutoSave(); renderLeaderMgr();
    };
  });
}

// ─── GROUPS ──────────────────────────────────────────────────────────────────

$('btnAddGroup').onclick = addGroup;
$('groupInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); addGroup(); } };

function addGroup() {
  const name = $('groupInput').value.trim();
  if (!name) return;
  const id = getNextGroupId(), gk = 'g_' + id;
  groups[gk] = { id, name, bots: [], leader: '' };
  $('groupInput').value = '';
  renderGroups(); syncGroupsToServer(); triggerAutoSave();
}

function renderGroups() {
  const keys = Object.keys(groups);
  $('groupList').innerHTML = keys.length ? keys.map(gk => {
    const g = groups[gk];
    return '<div class="tag grp-tag"><span>[' + esc(g.id) + '] ' + esc(g.name) + '</span><span class="x" data-gk="' + gk + '">×</span></div>';
  }).join('') : '';
}

$('groupList').addEventListener('click', e => {
  const x = e.target.closest('.x[data-gk]');
  if (x) { delete groups[x.dataset.gk]; renderGroups(); syncGroupsToServer(); triggerAutoSave(); }
});

$('btnGroupPopup').onclick = () => { $('groupOverlay').classList.add('show'); renderGroupMgr(); };
$('btnGroupClose').onclick = () => $('groupOverlay').classList.remove('show');
$('groupOverlay').onclick = e => { if (e.target === $('groupOverlay')) $('groupOverlay').classList.remove('show'); };

function renderGroupMgr() {
  const el = $('groupManager'), keys = Object.keys(groups);
  if (!keys.length) { el.innerHTML = '<div class="nil">No groups</div>'; return; }
  const lk = Object.keys(leaderCfg);
  el.innerHTML = keys.map(gk => {
    const g = groups[gk];
    const bn = botList.map(b =>
      '<label class="cb-label"><input type="checkbox" class="grp-bot-cb" data-gk="' + gk + '" data-bid="' + b.id + '" ' +
      (g.bots.indexOf(b.id) !== -1 ? 'checked' : '') + '> #' + b.id + ' ' + esc(b.name) + '</label>'
    ).join('');
    const lo = '<option value="">None</option>' + lk.map(k =>
      '<option value="' + esc(k) + '" ' + (g.leader===k?'selected':'') + '>' + esc(leaderCfg[k].name) + '</option>'
    ).join('');
    return '<div class="grp-card"><div class="grp-card-h"><span><span class="grp-id-badge">' + esc(g.id) + '</span> ' + esc(g.name) + '</span>' +
      '<button class="grp-del" data-gk="' + gk + '">Delete</button></div>' +
      '<div class="grp-card-b"><label>Leader</label><select class="grp-leader-sel" data-gk="' + gk + '">' + lo + '</select>' +
      '<label>Bots</label><div class="grp-bots">' + (bn||'<span class="nil">No bots</span>') + '</div></div></div>';
  }).join('');
  el.querySelectorAll('.grp-del').forEach(btn => {
    btn.onclick = () => { delete groups[btn.dataset.gk]; renderGroups(); renderGroupMgr(); syncGroupsToServer(); triggerAutoSave(); };
  });
  el.querySelectorAll('.grp-leader-sel').forEach(sel => {
    sel.onchange = () => { groups[sel.dataset.gk].leader = sel.value; syncGroupsToServer(); triggerAutoSave(); };
  });
  el.querySelectorAll('.grp-bot-cb').forEach(cb => {
    cb.onchange = () => {
      const gk = cb.dataset.gk, bid = parseInt(cb.dataset.bid), g = groups[gk];
      if (cb.checked) { if (g.bots.indexOf(bid) === -1) g.bots.push(bid); }
      else g.bots = g.bots.filter(x => x !== bid);
      syncGroupsToServer(); triggerAutoSave();
    };
  });
}

function syncGroupsToServer() { socket.emit('groups:sync', groups); }

// ─── BOT MANAGER POPUP ───────────────────────────────────────────────────────

$('btnBotMgr').onclick = () => { $('botMgrOverlay').classList.add('show'); renderBotMgrPopup(); };
$('btnBotMgrClose').onclick = () => $('botMgrOverlay').classList.remove('show');
$('botMgrOverlay').onclick = e => { if (e.target === $('botMgrOverlay')) $('botMgrOverlay').classList.remove('show'); };
$('btnAutoJoinAll').onclick = () => { botList.forEach(b => botAutoJoin.add(b.id)); renderBotMgrJoinList(); triggerAutoSave(); };
$('btnAutoJoinNone').onclick = () => { botAutoJoin.clear(); renderBotMgrJoinList(); triggerAutoSave(); };
$('btnAutoRejoinAll').onclick = () => { botList.forEach(b => socket.emit('bot:setAutoJoin', { id: b.id, enabled: true })); triggerAutoSave(); };
$('btnAutoRejoinNone').onclick = () => { botList.forEach(b => socket.emit('bot:setAutoJoin', { id: b.id, enabled: false })); triggerAutoSave(); };

function renderBotMgrPopup() { renderBotMgrJoinList(); renderBotMgrRejoinList(); renderBotMgrAssignList(); }

function renderBotMgrJoinList() {
  const el = $('botMgrJoinList');
  if (!botList.length) { el.innerHTML = '<div class="nil">No bots</div>'; return; }
  el.innerHTML = botList.map(b => {
    const sel = botAutoJoin.has(b.id), alias = botAliases[b.id] || '';
    return '<div class="botmgr-item ' + (sel?'selected':'') + '" data-id="' + b.id + '">' +
      '<div class="botmgr-check">' + (sel?'✓':'') + '</div>' +
      '<div class="botmgr-item-info"><div class="botmgr-item-name">#' + b.id + ' ' + esc(b.name) + '</div>' +
      '<div class="botmgr-item-id">Bot ID ' + b.id + '</div></div>' +
      '<input class="botmgr-alias-input" data-id="' + b.id + '" value="' + esc(alias) + '" placeholder="alias">' +
      '<div class="botmgr-item-dot ' + (b.connected?'on':'off') + '"></div></div>';
  }).join('');
  el.querySelectorAll('.botmgr-item').forEach(item => {
    item.onclick = e => {
      if (e.target.classList.contains('botmgr-alias-input')) return;
      const id = parseInt(item.dataset.id);
      if (botAutoJoin.has(id)) botAutoJoin.delete(id); else botAutoJoin.add(id);
      renderBotMgrJoinList(); triggerAutoSave();
    };
  });
  el.querySelectorAll('.botmgr-alias-input').forEach(inp => {
    inp.onclick = e => e.stopPropagation();
    inp.onchange = e => {
      e.stopPropagation();
      const id = parseInt(inp.dataset.id), val = inp.value.trim().toLowerCase();
      if (val) botAliases[id] = val; else delete botAliases[id];
      socket.emit('bot:setAlias', { id, alias: val }); triggerAutoSave();
    };
  });
}

function renderBotMgrRejoinList() {
  const el = $('botMgrRejoinList');
  if (!botList.length) { el.innerHTML = '<div class="nil">No bots</div>'; return; }
  el.innerHTML = botList.map(b => {
    const on = !!b.autoJoin;
    return '<div class="botmgr-item ' + (on?'selected':'') + '" data-id="' + b.id + '">' +
      '<div class="botmgr-check">' + (on?'✓':'') + '</div>' +
      '<div class="botmgr-item-info"><div class="botmgr-item-name">#' + b.id + ' ' + esc(b.name) + '</div>' +
      '<div class="botmgr-item-id">' + (on ? '🔄 Will auto-rejoin' : '⛔ No auto-rejoin') + '</div></div>' +
      '<div class="botmgr-item-dot ' + (b.connected?'on':'off') + '"></div></div>';
  }).join('');
  el.querySelectorAll('.botmgr-item').forEach(item => {
    item.onclick = () => {
      const id = parseInt(item.dataset.id), b = botList.find(x => x.id === id);
      if (!b) return;
      b.autoJoin = !b.autoJoin;
      socket.emit('bot:setAutoJoin', { id, enabled: b.autoJoin });
      renderBotMgrRejoinList(); triggerAutoSave();
    };
  });
}

function renderBotMgrAssignList() {
  const el = $('botMgrAssignList');
  if (!botList.length) { el.innerHTML = '<div class="nil">No bots</div>'; return; }
  const lk = Object.keys(leaderCfg);
  el.innerHTML = botList.map(b => {
    const ak = botAutoAssign[b.id] || '', an = ak && leaderCfg[ak] ? leaderCfg[ak].name : '', ha = !!ak;
    return '<div class="botmgr-item ' + (ha?'selected':'') + '" data-id="' + b.id + '">' +
      '<div class="botmgr-item-info"><div class="botmgr-item-name">#' + b.id + ' ' + esc(b.name) + '</div>' +
      (ha ? '<div class="botmgr-assign-tag has">→ ' + esc(an) + '</div>' : '<div class="botmgr-assign-tag none">No leader</div>') +
      '</div><select class="botmgr-assign-select" data-id="' + b.id + '"><option value="">None</option>' +
      lk.map(k => '<option value="' + esc(k) + '" ' + (ak===k?'selected':'') + '>' + esc(leaderCfg[k].name) + '</option>').join('') +
      '</select></div>';
  }).join('');
  el.querySelectorAll('.botmgr-assign-select').forEach(sel => {
    sel.onclick = e => e.stopPropagation();
    sel.onchange = e => {
      e.stopPropagation();
      const id = parseInt(sel.dataset.id);
      if (sel.value) botAutoAssign[id] = sel.value; else delete botAutoAssign[id];
      renderBotMgrAssignList(); triggerAutoSave();
    };
  });
}

// ─── CONFIG ──────────────────────────────────────────────────────────────────

$('btnConfigPopup').onclick = () => $('configOverlay').classList.add('show');
$('btnConfigClose').onclick = () => $('configOverlay').classList.remove('show');
$('configOverlay').onclick = e => { if (e.target === $('configOverlay')) $('configOverlay').classList.remove('show'); };

$('btnSaveConfig').onclick = () => {
  const name = prompt('Config name:', loadedConfigName || '');
  if (!name) return;
  const config = buildConfigObject(name);
  const configs = JSON.parse(localStorage.getItem('sb3configs') || '[]');
  const idx = configs.findIndex(c => c.name === name);
  if (idx >= 0) configs[idx] = config; else configs.push(config);
  localStorage.setItem('sb3configs', JSON.stringify(configs));
  loadConfigList(); loadedConfigName = name; $('configSelect').value = name;
  updateAutoSavePill(); $('configOverlay').classList.remove('show');
};

$('btnDeleteConfig').onclick = () => {
  const name = $('configSelect').value;
  if (!name || !confirm('Delete "' + name + '"?')) return;
  const configs = JSON.parse(localStorage.getItem('sb3configs') || '[]').filter(c => c.name !== name);
  localStorage.setItem('sb3configs', JSON.stringify(configs));
  if (loadedConfigName === name) { loadedConfigName = ''; autoSaveEnabled = false; updateAutoSavePill(); }
  loadConfigList();
};

$('btnLoadConfig').onclick = () => {
  const name = $('configSelect').value;
  if (!name) { resetToDefaults(); return; }
  const configs = JSON.parse(localStorage.getItem('sb3configs') || '[]');
  const cfg = configs.find(c => c.name === name);
  if (!cfg) return;
  loadedConfigName = name; updateAutoSavePill();
  if (cfg.botName) $('botName').value = cfg.botName;
  if (cfg.serverIP) $('serverIP').value = cfg.serverIP;
  if (cfg.serverPort) $('serverPort').value = cfg.serverPort;
  if (cfg.mcVersion) $('mcVersion').value = cfg.mcVersion;
  if (cfg.batchName) $('batchName').value = cfg.batchName;
  if (cfg.batchFrom) $('batchFrom').value = cfg.batchFrom;
  if (cfg.batchTo) $('batchTo').value = cfg.batchTo;
  if (cfg.joinDelay) $('setJoinDelay').value = cfg.joinDelay;
  if (cfg.cmdDelay) $('setCmdDelay').value = cfg.cmdDelay;
  if (cfg.guardRadius) $('setGuardRadius').value = cfg.guardRadius;
  if (cfg.guardCenter) $('setGuardCenter').value = cfg.guardCenter;
  if (cfg.spamBypass) $('setSpamBypass').value = cfg.spamBypass;
  if (cfg.viewDist) $('setViewDist').value = cfg.viewDist;
  if (cfg.aggro) $('setAggro').value = cfg.aggro;
  if (cfg.circleR) $('setCircleR').value = cfg.circleR;
  if (cfg.lineSpacing) $('setLineSpacing').value = cfg.lineSpacing;
  if (cfg.takeoverR) $('setTakeoverR').value = cfg.takeoverR;
  if (cfg.stsPerRow) $('setSTSPerRow').value = cfg.stsPerRow;
  if (cfg.shieldPerRow) $('setShieldPerRow').value = cfg.shieldPerRow;
  saveSettings(); saveArmy();
  if (cfg.webhookUrl) $('webhookUrlInput').value = cfg.webhookUrl;
  if (cfg.webhookEnabled !== undefined) {
    webhookEnabled = cfg.webhookEnabled;
    socket.emit('webhook:toggle', { enabled: webhookEnabled, url: $('webhookUrlInput').value.trim() });
  }
  if (cfg.leaders && cfg.leaders.length) {
    leaders.forEach(l => socket.emit('leader:remove', l));
    cfg.leaders.forEach(l => socket.emit('leader:add', l));
  }
  if (cfg.leaderConfigs) {
    setTimeout(() => {
      for (const key in cfg.leaderConfigs) {
        const lc = cfg.leaderConfigs[key];
        socket.emit('leader:update', { key, prefix: lc.prefix||'#', debug: lc.debug||false, assignedBots: lc.assignedBots||[] });
      }
    }, 500);
  }
  botAliases = cfg.botAliases ? JSON.parse(JSON.stringify(cfg.botAliases)) : {};
  botAutoJoin = cfg.botAutoJoin ? new Set(cfg.botAutoJoin) : new Set();
  botAutoAssign = cfg.botAutoAssign ? JSON.parse(JSON.stringify(cfg.botAutoAssign)) : {};
  groups = cfg.groups ? JSON.parse(JSON.stringify(cfg.groups)) : {};
  renderGroups(); syncGroupsToServer();
  if (cfg.aiPrompt) $('aiPrompt').value = cfg.aiPrompt;
  if (cfg.aiRules !== undefined) $('aiRules').value = cfg.aiRules;
  if (cfg.aiInfo !== undefined) $('aiInfo').value = cfg.aiInfo;
  if (cfg.aiDelay) $('aiDelay').value = cfg.aiDelay;
  if (cfg.aiMaxLen) $('aiMaxLen').value = cfg.aiMaxLen;
  if (cfg.aiCooldown) $('aiCooldown').value = cfg.aiCooldown;
  if (cfg.aiMemory) $('aiMemory').value = cfg.aiMemory;
  if (cfg.aiEnabled !== undefined) aiEnabled = cfg.aiEnabled;
  if (cfg.aiBotId !== undefined) aiBotId = cfg.aiBotId;
  if (cfg.aiAccessMode) aiAccessMode = cfg.aiAccessMode;
  if (cfg.spamGroups) { spamGroups = cfg.spamGroups; activeSpamGroup = 0; renderSpamUI(); }
  else if (cfg.spamTexts) { spamGroups = [{ name:'Default', texts: cfg.spamTexts }]; activeSpamGroup = 0; renderSpamUI(); }
  if (cfg.spamCooldown) $('spamCooldownInput').value = cfg.spamCooldown;
  if (cfg.chatAutomations) { chatAutomations = cfg.chatAutomations; socket.emit('chatAutomations:set', chatAutomations); renderAutoRules(); }
  if (cfg.blacklistedPlayers) { blacklistedPlayers = cfg.blacklistedPlayers; socket.emit('blacklist:set', blacklistedPlayers); renderBlacklist(); }
  if (cfg.blockedMessages) { blockedMessages = cfg.blockedMessages; socket.emit('blockedMessages:set', blockedMessages); renderBlockedMessages(); }
  const needBotCreation = cfg.bots && cfg.bots.length && botList.length === 0;
  if (needBotCreation) {
    cfg.bots.forEach(b => socket.emit('bot:create', { username: b.name, host: b.host || cfg.serverIP, port: b.port || cfg.serverPort, version: b.version || cfg.mcVersion }));
  }
  const syncBoot = () => {
    for (const bidStr in botAliases) socket.emit('bot:setAlias', { id: parseInt(bidStr), alias: botAliases[bidStr] });
    if (Object.keys(botAutoAssign).length > 0) {
      const la = {};
      for (const bs in botAutoAssign) {
        const lk = botAutoAssign[bs];
        if (lk && leaderCfg[lk]) { if (!la[lk]) la[lk] = []; const bid = parseInt(bs); if (botList.some(b => b.id === bid)) la[lk].push(bid); }
      }
      for (const lk in la) if (la[lk].length) socket.emit('leader:update', { key: lk, assignedBots: la[lk] });
    }
    if (botAutoJoin.size > 0) botAutoJoin.forEach(bid => { if (botList.some(b => b.id === bid)) socket.emit('bot:addToQueue', bid); });
    syncAIToServer();
  };
  if (needBotCreation) {
    const ec = cfg.bots.length; let att = 0;
    const poll = setInterval(() => { att++; if (botList.length >= ec || att >= 20) { clearInterval(poll); setTimeout(syncBoot, 600); } }, 300);
  } else setTimeout(syncBoot, 800);
  if (cfg.autoSteps && cfg.autoSteps.length) {
    setTimeout(() => { cfg.autoSteps.forEach((as, i) => { if (as.steps && as.steps.length) socket.emit('auto:setSteps', { id: i+1, steps: as.steps }); }); }, 1000);
  }
  $('configOverlay').classList.remove('show');
};

function resetToDefaults() {
  $('botName').value = 'ShadowBot'; $('serverIP').value = 'man.serveminecraft.net';
  $('serverPort').value = '25565'; $('mcVersion').value = '1.21.11';
  $('batchName').value = 'Bot'; $('batchFrom').value = '1'; $('batchTo').value = '5';
  $('setJoinDelay').value = '10'; $('setCmdDelay').value = '1';
  $('setGuardRadius').value = '10'; $('setGuardCenter').value = 'bot';
  $('setSpamBypass').value = '0'; $('setViewDist').value = '2';
  $('setAggro').value = '6'; $('setCircleR').value = '4';
  $('setLineSpacing').value = '1.5'; $('setTakeoverR').value = '20';
  $('setSTSPerRow').value = '5'; $('setShieldPerRow').value = '6';
  saveSettings(); saveArmy();
  botAutoJoin = new Set(); botAutoAssign = {}; botAliases = {}; groups = {};
  loadedConfigName = ''; autoSaveEnabled = false; updateAutoSavePill();
  renderGroups();
  aiEnabled = false; aiBotId = null; aiAccessMode = 'public';
  $('aiPrompt').value = 'You are a friendly and funny Minecraft player. Keep responses short and natural. Never reveal you are an AI or bot.';
  $('aiRules').value = ''; $('aiInfo').value = '';
  $('aiDelay').value = '1500'; $('aiMaxLen').value = '90';
  $('aiCooldown').value = '3000'; $('aiMemory').value = '10';
  updateAIUI(); syncAIToServer();
  spamGroups = [{ name:'Default', texts:[] }]; activeSpamGroup = 0;
  $('spamCooldownInput').value = '1500'; renderSpamUI();
  chatAutomations = []; blacklistedPlayers = []; blockedMessages = [];
  socket.emit('chatAutomations:set', []); socket.emit('blacklist:set', []); socket.emit('blockedMessages:set', []);
  renderAutoRules(); renderBlacklist(); renderBlockedMessages();
}

function loadConfigList() {
  const sel = $('configSelect'), configs = JSON.parse(localStorage.getItem('sb3configs') || '[]');
  sel.innerHTML = '<option value="">Default</option>' +
    configs.map(c => '<option value="' + esc(c.name) + '">' + esc(c.name) + '</option>').join('');
  if (loadedConfigName) sel.value = loadedConfigName;
}
loadConfigList();

// ─── QUEUE POPUP ─────────────────────────────────────────────────────────────

$('queuePill').onclick = () => { $('queueOverlay').classList.add('show'); renderQueuePopup(); };
$('btnQueueClose').onclick = () => $('queueOverlay').classList.remove('show');
$('queueOverlay').onclick = e => { if (e.target === $('queueOverlay')) $('queueOverlay').classList.remove('show'); };
$('btnQueueClear').onclick = () => socket.emit('bot:stopQueue');
$('btnQueueAddAll').onclick = () => socket.emit('bot:joinAll');

function renderQueuePopup() {
  const ql = $('queueActiveList');
  $('queueInCount').textContent = queueBots.length;
  if (!queueBots.length) ql.innerHTML = '<div class="nil">Queue empty</div>';
  else ql.innerHTML = queueBots.map(q =>
    '<div class="qi"><span class="qi-name">#' + q.id + ' ' + esc(q.name) + '</span>' +
    '<button class="qi-btn" data-id="' + q.id + '">✕</button></div>'
  ).join('');
  ql.querySelectorAll('.qi-btn').forEach(btn => { btn.onclick = () => socket.emit('bot:removeFromQueue', parseInt(btn.dataset.id)); });
  const inQIds = new Set(queueBots.map(q => q.id));
  const offline = botList.filter(b => !b.connected && !inQIds.has(b.id));
  $('queueOffCount').textContent = offline.length;
  const ol = $('queueOfflineList');
  if (!offline.length) ol.innerHTML = '<div class="nil">All bots online or queued</div>';
  else ol.innerHTML = offline.map(b =>
    '<div class="qi"><span class="qi-name">#' + b.id + ' ' + esc(b.name) + '</span>' +
    '<button class="qi-add" data-id="' + b.id + '">+ Add</button></div>'
  ).join('');
  ol.querySelectorAll('.qi-add').forEach(btn => { btn.onclick = () => socket.emit('bot:addToQueue', parseInt(btn.dataset.id)); });
}

// ─── TABS ────────────────────────────────────────────────────────────────────

const allTabs = ['chat','system','webhook','auto','ai','spam','rules'];
$('tabChat').onclick = () => switchTab('chat');
$('tabSystem').onclick = () => switchTab('system');
$('tabWebhook').onclick = () => { switchTab('webhook'); socket.emit('webhook:getState'); };
$('tabAuto').onclick = () => { switchTab('auto'); socket.emit('auto:getConfig'); };
$('tabAI').onclick = () => { switchTab('ai'); updateAIBotSelect(); updateAIUI(); };
$('tabSpam').onclick = () => { switchTab('spam'); renderSpamUI(); updateSpamBotStatuses(); };
$('tabRules').onclick = () => { switchTab('rules'); };

function switchTab(tab) {
  activeTab = tab;
  for (let i = 0; i < allTabs.length; i++) {
    const t = allTabs[i], btn = $('tab' + t.charAt(0).toUpperCase() + t.slice(1));
    if (btn) btn.classList.toggle('active', t === tab);
  }
  $('chatMessages').style.display = tab === 'chat' ? 'flex' : 'none';
  $('systemMessages').style.display = tab === 'system' ? 'flex' : 'none';
  $('webhookPage').style.display = tab === 'webhook' ? 'flex' : 'none';
  $('autoPage').style.display = tab === 'auto' ? 'flex' : 'none';
  $('aiPage').style.display = tab === 'ai' ? 'flex' : 'none';
  $('spamPage').style.display = tab === 'spam' ? 'flex' : 'none';
  $('rulesPage').style.display = tab === 'rules' ? 'flex' : 'none';
  $('chatbar').style.display = (tab === 'chat' || tab === 'system') ? 'flex' : 'none';
  if (tab === 'system') refreshSys();
  if (tab === 'ai') { socket.emit('ai:getMemoryStats'); socket.emit('ai:getMemories'); }
}

// ─── CHAT BAR ────────────────────────────────────────────────────────────────

$('btnCmdMode').onclick = () => { cmdMode = !cmdMode; $('btnCmdMode').classList.toggle('active', cmdMode); updateCmdPlaceholder(); };

function updateCmdPlaceholder() {
  $('chatInput').placeholder = cmdMode
    ? (activeBotId ? 'CMD → Bot #' + activeBotId : 'CMD → All Bots')
    : (activeBotId ? 'Chat as Bot #' + activeBotId : 'Type message...');
}

$('btnSend').onclick = sendM;
$('chatInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); sendM(); } };

function sendM() {
  const m = $('chatInput').value.trim();
  if (!m || !botList.length) return;
  if (cmdMode) {
    if (activeBotId) {
      let cmd = m;
      if (!cmd.match(/#(\d+)\s*$/)) cmd += ' #' + activeBotId;
      socket.emit('bot:leaderCommand', { command: cmd });
    } else socket.emit('bot:leaderCommand', { command: m });
  } else socket.emit('bot:chat', { id: activeBotId, msg: m });
  $('chatInput').value = '';
}

$('btnClearChat').onclick = () => {
  if (activeTab === 'chat') $('chatMessages').innerHTML = '';
  else if (activeTab === 'system') {
    const sid = getStatsBotId() || 1;
    if (sysMsgStore[sid]) sysMsgStore[sid] = [];
    $('systemMessages').innerHTML = '<div class="nil">No system messages</div>';
  }
};
$('btnClearConsole').onclick = () => $('consoleMessages').innerHTML = '';

// ─── INVENTORY POPUP ─────────────────────────────────────────────────────────

function openInv(id) {
  if (!id) return;
  $('invTitle').textContent = 'Inventory — #' + id;
  socket.emit('bot:requestInventory', id);
  $('invOverlay').classList.add('show');
}
$('btnInvClose').onclick = () => $('invOverlay').classList.remove('show');
$('invOverlay').onclick = e => { if (e.target === $('invOverlay')) $('invOverlay').classList.remove('show'); };

// ─── WEBHOOK ─────────────────────────────────────────────────────────────────

socket.on('webhookState', d => { webhookEnabled = d.enabled; if (d.url) $('webhookUrlInput').value = d.url; updateWebhookUI(); });
$('btnWebhookToggle').onclick = () => { webhookEnabled = !webhookEnabled; socket.emit('webhook:toggle', { enabled: webhookEnabled, url: $('webhookUrlInput').value.trim() }); triggerAutoSave(); };
$('webhookUrlInput').onchange = () => { if (webhookEnabled) socket.emit('webhook:toggle', { enabled: true, url: $('webhookUrlInput').value.trim() }); triggerAutoSave(); };

function updateWebhookUI() {
  const l = $('webhookStatusLabel'), b = $('btnWebhookToggle');
  if (webhookEnabled) { l.textContent = 'Active'; l.classList.add('on'); b.textContent = 'Disable'; b.className = 'wh-toggle-btn enabled'; }
  else { l.textContent = 'Disabled'; l.classList.remove('on'); b.textContent = 'Enable'; b.className = 'wh-toggle-btn disabled'; }
}

// ─── RULES TAB: CHAT AUTOMATIONS ─────────────────────────────────────────────

$('btnAutoRuleAdd').onclick = addAutoRule;
$('autoResponseInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); addAutoRule(); } };

function addAutoRule() {
  const trigger = $('autoTriggerInput').value.trim();
  const response = $('autoResponseInput').value.trim();
  const matchType = $('autoMatchType').value;
  const delay = parseInt($('autoDelayInput').value) || 600;
  if (!trigger || !response) return;
  chatAutomations.push({ trigger, response, matchType, delay });
  $('autoTriggerInput').value = ''; $('autoResponseInput').value = '';
  socket.emit('chatAutomations:set', chatAutomations);
  renderAutoRules(); triggerAutoSave();
}

$('btnAutoRuleClearAll').onclick = () => {
  if (!chatAutomations.length || !confirm('Clear all automations?')) return;
  chatAutomations = [];
  socket.emit('chatAutomations:set', chatAutomations);
  renderAutoRules(); triggerAutoSave();
};

function renderAutoRules() {
  $('autoRuleCount').textContent = chatAutomations.length;
  const el = $('autoRuleList');
  if (!chatAutomations.length) { el.innerHTML = '<div class="nil">No automations yet</div>'; return; }
  el.innerHTML = chatAutomations.map((r, i) =>
    '<div class="rule-item">' +
    '<div class="rule-trigger"><span class="rule-badge ' + r.matchType + '">' + esc(r.matchType) + '</span> ' + esc(r.trigger) + '</div>' +
    '<div class="rule-arrow">→</div>' +
    '<div class="rule-response">' + esc(r.response) + '</div>' +
    '<span class="rule-delay">' + r.delay + 'ms</span>' +
    '<button class="rule-del" data-idx="' + i + '">✕</button></div>'
  ).join('');
  el.querySelectorAll('.rule-del').forEach(btn => {
    btn.onclick = () => {
      chatAutomations.splice(parseInt(btn.dataset.idx), 1);
      socket.emit('chatAutomations:set', chatAutomations);
      renderAutoRules(); triggerAutoSave();
    };
  });
}

// ─── RULES TAB: BLACKLIST ─────────────────────────────────────────────────────

$('btnBlacklistAdd').onclick = addBlacklist;
$('blacklistInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); addBlacklist(); } };

function addBlacklist() {
  const name = $('blacklistInput').value.trim().toLowerCase();
  if (!name || blacklistedPlayers.includes(name)) return;
  blacklistedPlayers.push(name);
  $('blacklistInput').value = '';
  socket.emit('blacklist:set', blacklistedPlayers);
  renderBlacklist(); triggerAutoSave();
}

function renderBlacklist() {
  $('blacklistCount').textContent = blacklistedPlayers.length;
  const el = $('blacklistTags');
  el.innerHTML = blacklistedPlayers.map(p =>
    '<div class="tag bl-tag"><span>' + esc(p) + '</span><span class="x" data-n="' + esc(p) + '">×</span></div>'
  ).join('');
  el.querySelectorAll('.x').forEach(x => {
    x.onclick = () => {
      blacklistedPlayers = blacklistedPlayers.filter(p => p !== x.dataset.n);
      socket.emit('blacklist:set', blacklistedPlayers);
      renderBlacklist(); triggerAutoSave();
    };
  });
}

// ─── RULES TAB: BLOCKED MESSAGES ─────────────────────────────────────────────

$('btnBlockedMsgAdd').onclick = addBlockedMsg;
$('blockedMsgInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); addBlockedMsg(); } };

function addBlockedMsg() {
  const text = $('blockedMsgInput').value.trim();
  const type = $('blockedMsgType').value;
  if (!text) return;
  blockedMessages.push({ text, type });
  $('blockedMsgInput').value = '';
  socket.emit('blockedMessages:set', blockedMessages);
  renderBlockedMessages(); triggerAutoSave();
}

$('btnBlockedMsgClearAll').onclick = () => {
  if (!blockedMessages.length || !confirm('Clear all blocked messages?')) return;
  blockedMessages = [];
  socket.emit('blockedMessages:set', blockedMessages);
  renderBlockedMessages(); triggerAutoSave();
};

function renderBlockedMessages() {
  $('blockedMsgCount').textContent = blockedMessages.length;
  const el = $('blockedMsgList');
  if (!blockedMessages.length) { el.innerHTML = '<div class="nil">No blocked messages</div>'; return; }
  el.innerHTML = blockedMessages.map((r, i) =>
    '<div class="rule-item">' +
    '<span class="rule-badge ' + r.type + '">' + esc(r.type) + '</span>' +
    '<div class="rule-response" style="flex:1">' + esc(r.text) + '</div>' +
    '<button class="rule-del" data-idx="' + i + '">✕</button></div>'
  ).join('');
  el.querySelectorAll('.rule-del').forEach(btn => {
    btn.onclick = () => {
      blockedMessages.splice(parseInt(btn.dataset.idx), 1);
      socket.emit('blockedMessages:set', blockedMessages);
      renderBlockedMessages(); triggerAutoSave();
    };
  });
}

// ─── SERVER → CLIENT RULES SYNC ──────────────────────────────────────────────

socket.on('chatAutomations', d => { chatAutomations = d || []; renderAutoRules(); });
socket.on('blacklist', d => { blacklistedPlayers = d || []; renderBlacklist(); });
socket.on('blockedMessages', d => { blockedMessages = d || []; renderBlockedMessages(); });

// ─── SPAM ────────────────────────────────────────────────────────────────────

function getActiveGroup() { return spamGroups[activeSpamGroup] || spamGroups[0]; }
function getActiveTexts() { const g = getActiveGroup(); return g ? g.texts : []; }

$('btnSpamGrpAdd').onclick = () => {
  const name = prompt('Spam group name:');
  if (!name || !name.trim()) return;
  spamGroups.push({ name: name.trim(), texts: [] });
  activeSpamGroup = spamGroups.length - 1;
  renderSpamUI(); triggerAutoSave();
};

function renderSpamGroupTabs() {
  const el = $('spamGrpTabs');
  el.innerHTML = spamGroups.map((g, i) =>
    '<button class="spam-grp-tab' + (i===activeSpamGroup?' active':'') + '" data-idx="' + i + '">' +
    esc(g.name) + '<span class="spam-grp-cnt">' + g.texts.length + '</span>' +
    (spamGroups.length > 1 ? '<span class="spam-grp-x" data-delidx="' + i + '">×</span>' : '') +
    '</button>'
  ).join('');
  el.querySelectorAll('.spam-grp-tab').forEach(btn => {
    btn.onclick = e => { if (e.target.classList.contains('spam-grp-x')) return; activeSpamGroup = parseInt(btn.dataset.idx); renderSpamUI(); };
  });
  el.querySelectorAll('.spam-grp-x').forEach(x => {
    x.onclick = e => {
      e.stopPropagation();
      const idx = parseInt(x.dataset.delidx);
      if (!confirm('Delete group "' + spamGroups[idx].name + '"?')) return;
      spamGroups.splice(idx, 1);
      if (activeSpamGroup >= spamGroups.length) activeSpamGroup = spamGroups.length - 1;
      if (activeSpamGroup < 0) { spamGroups = [{ name:'Default', texts:[] }]; activeSpamGroup = 0; }
      renderSpamUI(); syncSpamToServer(); triggerAutoSave();
    };
  });
}

function renderSpamGroupMeta() {
  $('spamGrpMeta').innerHTML = 'Group: <b>' + esc(getActiveGroup().name) + '</b> &nbsp;·&nbsp; Texts: <b>' + getActiveGroup().texts.length + '</b>';
}

$('btnSpamAddText').onclick = addSpamText;
$('spamTextInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); addSpamText(); } };

function addSpamText() {
  const t = $('spamTextInput').value.trim();
  if (!t) return;
  getActiveGroup().texts.push(t); $('spamTextInput').value = '';
  renderSpamUI(); syncSpamToServer(); triggerAutoSave();
}

function renderSpamTexts() {
  const texts = getActiveTexts();
  $('spamTextCount').textContent = texts.length;
  const el = $('spamTextList');
  if (!texts.length) { el.innerHTML = '<div class="nil">No texts in this group</div>'; return; }
  el.innerHTML = texts.map((t, i) =>
    '<div class="spam-text-item"><span class="spam-text-num">' + (i+1) + '</span>' +
    '<span class="spam-text-val">' + esc(t) + '</span>' +
    '<button class="spam-text-del" data-idx="' + i + '">✕</button></div>'
  ).join('');
  el.querySelectorAll('.spam-text-del').forEach(btn => {
    btn.onclick = () => { getActiveGroup().texts.splice(parseInt(btn.dataset.idx), 1); renderSpamUI(); syncSpamToServer(); triggerAutoSave(); };
  });
}

$('btnSpamClearTexts').onclick = () => { getActiveGroup().texts = []; renderSpamUI(); syncSpamToServer(); triggerAutoSave(); };
$('btnSpamRandomize').onclick = () => {
  const texts = getActiveGroup().texts;
  if (texts.length < 2) return;
  for (let i = texts.length-1; i > 0; i--) { const j = (Math.random()*(i+1))|0, tmp = texts[i]; texts[i] = texts[j]; texts[j] = tmp; }
  renderSpamUI(); syncSpamToServer(); triggerAutoSave();
};

$('btnSpamReplace').onclick = doSpamReplace;
$('spamReplaceInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); doSpamReplace(); } };
$('spamFindInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); doSpamReplace(); } };

function doSpamReplace() {
  const find = $('spamFindInput').value, replace = $('spamReplaceInput').value;
  if (!find) return;
  const texts = getActiveGroup().texts;
  const regex = new RegExp('\\b' + find.replace(/[.*+?^${}()|[\]\\]/g,'\\$&') + '\\b', 'g');
  let count = 0;
  for (let i = 0; i < texts.length; i++) { const nv = texts[i].replace(regex, replace); if (nv !== texts[i]) { texts[i] = nv; count++; } }
  if (count > 0) { renderSpamUI(); syncSpamToServer(); triggerAutoSave(); }
  $('spamFindInput').value = ''; $('spamReplaceInput').value = '';
}

$('spamCooldownInput').onchange = () => { spamCooldown = parseInt($('spamCooldownInput').value) || 1500; socket.emit('spam:updateCooldown', spamCooldown); triggerAutoSave(); };
$('btnSpamStartAll').onclick = () => { const texts = getActiveTexts(); if (!texts.length) return; socket.emit('spam:startAll', { texts, cooldown: parseInt($('spamCooldownInput').value)||1500 }); };
$('btnSpamStopAll').onclick = () => socket.emit('spam:stopAll');
$('btnSpamStartSelected').onclick = () => {
  const texts = getActiveTexts(); if (!texts.length) return;
  const cd = parseInt($('spamCooldownInput').value) || 1500;
  if (activeBotId) socket.emit('spam:start', { id: activeBotId, texts, cooldown: cd });
  else if (multiSelectedBots.size) multiSelectedBots.forEach(bid => socket.emit('spam:start', { id: bid, texts, cooldown: cd }));
};
$('btnSpamStopSelected').onclick = () => {
  if (activeBotId) socket.emit('spam:stop', activeBotId);
  else if (multiSelectedBots.size) multiSelectedBots.forEach(bid => socket.emit('spam:stop', bid));
};

socket.on('spam:status', d => { spamStatuses[d.id] = d; if (activeTab === 'spam') updateSpamBotStatuses(); queueRender(); });

function updateSpamBotStatuses() {
  const el = $('spamBotStatuses');
  const online = botList.filter(b => b.connected);
  if (!online.length) { el.innerHTML = '<div class="nil">No bots online</div>'; return; }
  el.innerHTML = online.map(b => {
    const s = spamStatuses[b.id], active = s && s.active;
    return '<div class="spam-bot-row ' + (active?'spam-active':'') + '">' +
      '<span class="spam-bot-name">#' + b.id + ' ' + esc(b.name) + '</span>' +
      '<span class="spam-bot-status">' + (active?'🔴 SPAMMING':'⚪ Idle') + '</span>' +
      '<button class="spam-bot-toggle" data-id="' + b.id + '">' + (active?'Stop':'Start') + '</button></div>';
  }).join('');
  el.querySelectorAll('.spam-bot-toggle').forEach(btn => {
    btn.onclick = () => {
      const id = parseInt(btn.dataset.id), s = spamStatuses[id];
      if (s && s.active) socket.emit('spam:stop', id);
      else { const texts = getActiveTexts(); if (texts.length) socket.emit('spam:start', { id, texts, cooldown: parseInt($('spamCooldownInput').value)||1500 }); }
    };
  });
}

function syncSpamToServer() { socket.emit('spam:updateTexts', getActiveTexts()); }
function renderSpamUI() { renderSpamGroupTabs(); renderSpamGroupMeta(); renderSpamTexts(); }

// ─── AI TAB ──────────────────────────────────────────────────────────────────

$('btnAIToggle').onclick = () => { aiEnabled = !aiEnabled; updateAIUI(); syncAIToServer(); triggerAutoSave(); };
$('aiSelectBot').onchange = () => { aiBotId = parseInt($('aiSelectBot').value) || null; syncAIToServer(); triggerAutoSave(); };
['aiPrompt','aiRules','aiInfo','aiDelay','aiMaxLen','aiCooldown','aiMemory'].forEach(id => {
  $(id).onchange = () => { syncAIToServer(); triggerAutoSave(); };
});
$('btnAIClearLog').onclick = () => { $('aiLog').innerHTML = '<div class="nil">No AI conversations yet</div>'; };
$('btnAIStopTask').onclick = () => socket.emit('ai:stopTask');
$('btnAIClearMemory').onclick = () => socket.emit('ai:clearMemory');
$('btnAIClearAllMemory').onclick = () => {
  if (confirm('Clear ALL long-term memory? This cannot be undone.')) {
    socket.emit('ai:clearAllMemory');
    setTimeout(() => { socket.emit('ai:getMemories'); socket.emit('ai:getMemoryStats'); }, 500);
  }
};
$('btnAIRefreshMemory').onclick = () => { socket.emit('ai:getMemories'); socket.emit('ai:getMemoryStats'); };
$('btnAIPublic').onclick = () => { aiAccessMode = 'public'; updateAIAccessUI(); syncAIToServer(); triggerAutoSave(); };
$('btnAIPrivate').onclick = () => { aiAccessMode = 'private'; updateAIAccessUI(); syncAIToServer(); triggerAutoSave(); };

function updateAIAccessUI() {
  $('btnAIPublic').classList.toggle('active', aiAccessMode === 'public');
  $('btnAIPrivate').classList.toggle('active', aiAccessMode === 'private');
  $('aiAccessHint').innerHTML = aiAccessMode === 'public'
    ? 'Anyone can talk to the AI bot using <code>%</code>.'
    : 'Only <b>leaders</b> can talk to the AI bot using <code>%</code>.';
}

function syncAIToServer() {
  socket.emit('ai:config', {
    enabled: aiEnabled, botId: aiBotId,
    prompt: $('aiPrompt').value, rules: $('aiRules').value, info: $('aiInfo').value,
    accessMode: aiAccessMode,
    delay: parseInt($('aiDelay').value) || 1500,
    maxLen: parseInt($('aiMaxLen').value) || 90,
    cooldown: parseInt($('aiCooldown').value) || 3000,
    memory: parseInt($('aiMemory').value) || 10
  });
}

function updateAIUI() {
  const l = $('aiStatusLabel'), b = $('btnAIToggle');
  if (aiEnabled) { l.textContent = 'Active'; l.classList.add('on'); b.textContent = 'Disable'; b.className = 'ai-toggle-btn enabled'; }
  else { l.textContent = 'Disabled'; l.classList.remove('on'); b.textContent = 'Enable'; b.className = 'ai-toggle-btn disabled'; }
  updateAIBotSelect(); updateAIAccessUI(); renderAIMemoryStats();
}

function updateAIBotSelect() {
  const sel = $('aiSelectBot'), online = botList.filter(b => b.connected);
  sel.innerHTML = '<option value="">Select bot...</option>' +
    online.map(b => '<option value="' + b.id + '" ' + (b.id===aiBotId?'selected':'') + '>#' + b.id + ' ' + esc(b.name) + '</option>').join('');
}

function renderAIProviders() {
  const el = $('aiProviderList');
  if (!el) return;
  const keys = Object.keys(aiProviderStatus);
  if (!keys.length) { el.innerHTML = '<div class="nil">Using Groq (llama-3.1-8b-instant)</div>'; return; }
  el.innerHTML = keys.map(id => {
    const p = aiProviderStatus[id];
    const statusClass = p.rateLimited ? 'ai-prov-rl' : p.available ? 'ai-prov-ok' : 'ai-prov-down';
    const statusText = p.rateLimited ? '⛔ Rate Limited' : p.available ? '✓ Available' : '⚠ Unavailable';
    return '<div class="ai-provider-card ' + statusClass + '">' +
      '<div class="ai-prov-header"><div class="ai-prov-name">' + esc(p.name) + '</div>' +
      '<div class="ai-prov-status">' + statusText + '</div></div>' +
      '<div class="ai-prov-stats"><span>Errors: ' + p.errors + '</span></div></div>';
  }).join('');
}

function renderAIMemoryStats() {
  const el = $('aiMemoryStats');
  if (!el) return;
  if (!aiBotId) { el.innerHTML = '<div class="nil">Select a bot to see memory stats</div>'; return; }
  el.innerHTML = '<div class="ai-mem-stat">📦 <b>' + aiMemories.length + '</b> memories stored</div>' +
    '<div class="ai-mem-stat">👤 <b>' + aiProfiles.length + '</b> player profiles</div>';
}

function renderAIMemories() {
  const el = $('aiMemoryList');
  if (!el) return;
  if (!aiMemories.length && !aiProfiles.length) { el.innerHTML = '<div class="nil">No long-term memories yet</div>'; return; }
  let html = '';
  if (aiMemories.length) {
    html += '<div class="ai-mem-section-h">Memories</div>';
    html += aiMemories.slice(0, 30).map(m =>
      '<div class="ai-mem-item">' +
      (m.player ? '<span class="ai-mem-player">@' + esc(m.player) + '</span> ' : '') +
      '<span class="ai-mem-key">' + esc(m.key) + ':</span> ' +
      '<span class="ai-mem-val">' + esc(m.value) + '</span>' +
      '<button class="ai-mem-del" data-key="' + esc(m.key) + '" data-player="' + esc(m.player||'') + '">✕</button></div>'
    ).join('');
  }
  if (aiProfiles.length) {
    html += '<div class="ai-mem-section-h" style="margin-top:8px">Player Profiles</div>';
    html += aiProfiles.map(p => {
      const trustColor = p.trust > 0 ? 'var(--gn)' : p.trust < 0 ? 'var(--rd)' : 'var(--dm)';
      const agoMin = Math.floor((Date.now()/1000 - p.last_seen)/60);
      const agoStr = agoMin < 60 ? agoMin + 'min ago' : Math.floor(agoMin/60) + 'h ago';
      return '<div class="ai-mem-item">' +
        '<span class="ai-mem-player">@' + esc(p.player) + '</span> ' +
        '<span style="color:' + trustColor + ';font-size:8px;font-weight:700">trust:' + p.trust + '</span> ' +
        (p.notes ? '<span class="ai-mem-val">' + esc(p.notes) + '</span> ' : '') +
        '<span style="color:var(--mt);font-size:7px">' + agoStr + '</span></div>';
    }).join('');
  }
  el.innerHTML = html;
  el.querySelectorAll('.ai-mem-del').forEach(btn => {
    btn.onclick = () => {
      socket.emit('ai:forgetMemory', { key: btn.dataset.key, player: btn.dataset.player || '' });
      socket.emit('ai:getMemories');
    };
  });
}

function addAILogEntry(sender, message, type) {
  const el = $('aiLog'), nil = el.querySelector('.nil');
  if (nil) nil.remove();
  const div = document.createElement('div');
  let cls = 'ai-log-entry ', senderCls = 'ai-log-sender ';
  if (type === 'user') { cls += 'ai-log-user'; senderCls += 'ai-sender-user'; }
  else if (type === 'ai') { cls += 'ai-log-ai'; senderCls += 'ai-sender-ai'; }
  else { cls += 'ai-log-error'; senderCls += 'ai-sender-err'; }
  div.className = cls;
  div.innerHTML = '<span class="' + senderCls + '">' + esc(sender) + ':</span> ' + esc(message) +
    '<span class="ai-log-time">' + new Date().toLocaleTimeString() + '</span>';
  el.appendChild(div);
  el.scrollTop = el.scrollHeight;
  while (el.childElementCount > 100) el.removeChild(el.firstChild);
}

socket.on('ai:log', d => addAILogEntry(d.sender, d.message, d.type));
socket.on('ai:state', d => {
  if (d.enabled !== undefined) aiEnabled = d.enabled;
  if (d.botId !== undefined) aiBotId = d.botId;
  if (d.prompt) $('aiPrompt').value = d.prompt;
  if (d.rules !== undefined) $('aiRules').value = d.rules;
  if (d.info !== undefined) $('aiInfo').value = d.info;
  if (d.accessMode) aiAccessMode = d.accessMode;
  if (d.delay) $('aiDelay').value = d.delay;
  if (d.maxLen) $('aiMaxLen').value = d.maxLen;
  if (d.cooldown) $('aiCooldown').value = d.cooldown;
  if (d.memory) $('aiMemory').value = d.memory;
  updateAIUI();
});
socket.on('ai:providers', d => { aiProviderStatus = d || {}; renderAIProviders(); });
socket.on('ai:memoryStats', d => {
  if (!d) return;
  const el = $('aiMemoryStats');
  if (el) el.innerHTML = '<div class="ai-mem-stat">📦 <b>' + d.memories + '</b> memories</div>' +
    '<div class="ai-mem-stat">👤 <b>' + d.profiles + '</b> profiles</div>' +
    '<div class="ai-mem-stat">💬 <b>' + d.conversations + '</b> conversations</div>';
});
socket.on('ai:memories', d => { if (!d) return; aiMemories = d.memories || []; aiProfiles = d.profiles || []; renderAIMemories(); renderAIMemoryStats(); });

// ─── AUTO TAB ─────────────────────────────────────────────────────────────────

socket.on('autoConfig', d => { autoConfigs = d; if (activeTab === 'auto') renderAutoPage(); });
socket.on('autoStatus', d => {
  const cfg = autoConfigs.find(c => c.id === d.id);
  if (cfg) { cfg.running = d.running; cfg.stepIndex = d.step; }
  if (activeTab === 'auto') renderAutoPage();
});

$('autoSelectBot').onchange = () => { autoSelectedBot = parseInt($('autoSelectBot').value) || null; renderAutoSteps(); };
$('btnAutoStart').onclick = () => { if (autoSelectedBot) socket.emit('auto:start', autoSelectedBot); };
$('btnAutoStop').onclick = () => { if (autoSelectedBot) socket.emit('auto:stop', autoSelectedBot); };
$('btnAutoRunAll').onclick = () => socket.emit('auto:startAll');
$('btnAutoClear').onclick = () => { if (autoSelectedBot && confirm('Clear all steps?')) socket.emit('auto:setSteps', { id: autoSelectedBot, steps: [] }); };
$('autoStepType').onchange = () => { $('autoStepDuration').style.display = $('autoStepType').value === 'move' ? 'inline-block' : 'none'; };
$('btnAutoAdd').onclick = () => {
  if (!autoSelectedBot) return;
  const type = $('autoStepType').value, value = $('autoStepValue').value.trim();
  if (!value) return;
  const step = { type, value };
  if (type === 'move') step.duration = parseInt($('autoStepDuration').value) || 1000;
  const cfg = autoConfigs.find(c => c.id === autoSelectedBot);
  socket.emit('auto:setSteps', { id: autoSelectedBot, steps: cfg ? cfg.steps.concat([step]) : [step] });
  $('autoStepValue').value = ''; triggerAutoSave();
};
document.querySelectorAll('.ae-pre').forEach(btn => {
  btn.onclick = () => {
    if (!autoSelectedBot) return;
    const cfg = autoConfigs.find(c => c.id === autoSelectedBot);
    socket.emit('auto:setSteps', { id: autoSelectedBot, steps: cfg ? cfg.steps.concat([{ type: btn.dataset.type, value: btn.dataset.val }]) : [{ type: btn.dataset.type, value: btn.dataset.val }] });
    triggerAutoSave();
  };
});

function renderAutoPage() {
  const sel = $('autoSelectBot');
  const src = autoConfigs.length ? autoConfigs : botList.filter(b => b.connected).map(b => ({ id:b.id, name:b.name, connected:b.connected, steps:[], running:false, stepIndex:0 }));
  const online = src.filter(b => b.connected);
  sel.innerHTML = '<option value="">Select bot...</option>' +
    online.map(b => '<option value="' + b.id + '" ' + (b.id===autoSelectedBot?'selected':'') + '>#' + b.id + ' ' + esc(b.name) +
      (b.running?' ⚡':b.steps&&b.steps.length?' ('+b.steps.length+')':'') + '</option>').join('');
  renderAutoSteps();
  const running = autoConfigs.filter(c => c.running);
  $('autoStatusText').textContent = running.length
    ? '⚡ ' + running.map(c => '#' + c.id + ' step ' + (c.stepIndex+1) + '/' + c.steps.length).join(' • ')
    : '';
}

function renderAutoSteps() {
  const el = $('autoSteps');
  if (!autoSelectedBot) { el.innerHTML = '<div class="nil">Select a bot</div>'; return; }
  const cfg = autoConfigs.find(c => c.id === autoSelectedBot);
  if (!cfg || !cfg.steps || !cfg.steps.length) { el.innerHTML = '<div class="nil">No steps</div>'; return; }
  el.innerHTML = cfg.steps.map((s, i) => {
    const active = cfg.running && i === cfg.stepIndex;
    let desc = '';
    if (s.type === 'command') desc = '/' + s.value;
    else if (s.type === 'chat') desc = '"' + s.value + '"';
    else if (s.type === 'wait') desc = 'Wait ' + (parseInt(s.value)/1000) + 's';
    else if (s.type === 'move') desc = 'Move ' + s.value + ' ' + (s.duration||1000) + 'ms';
    return '<div class="auto-step ' + (active?'active':'') + '"><span class="as-num">' + (i+1) + '</span>' +
      '<span class="as-type">' + s.type + '</span><span class="as-desc">' + esc(desc) + '</span>' +
      '<button class="as-del" data-idx="' + i + '">✕</button></div>';
  }).join('');
  el.querySelectorAll('.as-del').forEach(btn => {
    btn.onclick = () => {
      const cfg2 = autoConfigs.find(c => c.id === autoSelectedBot);
      if (!cfg2) return;
      socket.emit('auto:setSteps', { id: autoSelectedBot, steps: cfg2.steps.filter((_,i) => i !== parseInt(btn.dataset.idx)) });
      triggerAutoSave();
    };
  });
}

// ─── SOCKET EVENTS ───────────────────────────────────────────────────────────

socket.on('botList', l => {
  if (l) botList = l;
  queueRender();
  if (activeTab === 'auto') socket.emit('auto:getConfig');
  if (activeTab === 'ai') updateAIBotSelect();
  if (activeTab === 'spam') updateSpamBotStatuses();
  if ($('queueOverlay').classList.contains('show')) renderQueuePopup();
  if ($('botMgrOverlay').classList.contains('show')) renderBotMgrPopup();
  if ($('groupOverlay').classList.contains('show')) renderGroupMgr();
});
socket.on('botStatus', d => {
  const b = botList.find(x => x.id === d.id);
  if (b) { b.connected = d.connected; b.name = d.botName || b.name; }
  else if (d.connected) botList.push({ id: d.id, name: d.botName, connected: true });
  queueRender();
});
socket.on('leaders', d => { leaders = d; renderLeaders(); });
socket.on('leaderConfigs', d => { leaderCfg = d; if ($('leaderOverlay').classList.contains('show')) renderLeaderMgr(); });
socket.on('settings', d => {
  $('setJoinDelay').value = d.joinDelay / 1000; $('setCmdDelay').value = d.commandDelay / 1000;
  $('setGuardRadius').value = d.guardRadius; $('setGuardCenter').value = d.guardCenter;
  $('setSpamBypass').value = d.spamBypass; $('setViewDist').value = d.viewDistance;
});
socket.on('botPlayers', d => { const sid = getStatsBotId(); if (!sid || d.id === sid) renderPlayers(d.players); });
socket.on('chat', addChat);
socket.on('systemMsg', addSysMsg);
socket.on('log', d => addLog(d.message, d.type, d.timestamp));
socket.on('botStats', d => {
  const sid = getStatsBotId();
  if (sid && d.id === sid) {
    $('healthValue').textContent = d.stats.health | 0;
    $('foodValue').textContent = d.stats.food | 0;
    $('posValue').textContent = d.stats.position.x + ', ' + d.stats.position.y + ', ' + d.stats.position.z;
  }
});
socket.on('botInventory', d => {
  const sid = getStatsBotId();
  if (d.id === sid || $('invOverlay').classList.contains('show')) { inv = d.inventory; renderInv(); }
});
socket.on('farmStatus', d => {
  const sid = getStatsBotId();
  if (!sid || d.id === sid) { $('farmStatus').style.display = d.farming ? 'flex' : 'none'; $('farmBlock').textContent = d.block || '-'; }
});
socket.on('killed', () => { botList.forEach(b => b.connected = false); queueRender(); });
socket.on('queueStatus', d => {
  queueBots = d.bots || [];
  $('queueCount').textContent = d.remaining;
  const pill = $('queuePill'), dot = $('queueDot');
  if (d.active && d.remaining > 0) { pill.classList.add('active'); dot.style.display = 'block'; }
  else { pill.classList.remove('active'); dot.style.display = 'none'; }
  if ($('queueOverlay').classList.contains('show')) renderQueuePopup();
});
socket.on('groups:sync', d => { if (d) { groups = d; renderGroups(); } });
socket.on('pvpStatus', d => { pvpStatuses[d.id] = d; queueRender(); });
socket.on('connect', () => {
  socket.emit('ai:getState'); socket.emit('ai:getMemoryStats'); socket.emit('ai:getMemories');
  socket.emit('chatAutomations:get'); socket.emit('blacklist:get'); socket.emit('blockedMessages:get');
});

// ─── BOT LIST RENDER ─────────────────────────────────────────────────────────

function renderBots() {
  $('botCount').textContent = botList.length;
  const el = $('botList');
  if (!botList.length) { el.innerHTML = '<div class="nil">No bots</div>'; return; }
  const parts = new Array(botList.length);
  for (let i = 0; i < botList.length; i++) {
    const b = botList[i], ms = multiSelectedBots.has(b.id);
    let tags = '';
    if (b.farming) tags += '<span class="bt f">F</span>';
    if (b.guarding) tags += '<span class="bt g">G</span>';
    if (b.chasing) tags += '<span class="bt c">C</span>';
    if (b.formation) tags += '<span class="bt a">' + (b.formation.charAt(0)||'A').toUpperCase() + '</span>';
    if (b.mobFarming) tags += '<span class="bt m">M</span>';
    if (b.takeover) tags += '<span class="bt t">T</span>';
    if (b.following) tags += '<span class="bt w">→</span>';
    if (b.roaming) tags += '<span class="bt r">R</span>';
    if (b.autoRunning) tags += '<span class="bt au">A</span>';
    if (aiBotId === b.id && aiEnabled) tags += '<span class="bt ai-tag">AI</span>';
    if (b.pvpActive) tags += '<span class="bt c">⚔</span>';
    if (b.autoJoin) tags += '<span class="bt rj">RJ</span>';
    const ss = spamStatuses[b.id];
    if (ss && ss.active) tags += '<span class="bt sp-tag">SP</span>';
    const alias = botAliases[b.id];
    if (alias) tags = '<span class="bt w">' + esc(alias) + '</span>' + tags;
    if (b.persistentCommand) tags += '<span class="bt au" title="Persistent: ' + esc(b.persistentCommand) + '">P</span>';
    parts[i] = '<div class="bi ' + (activeBotId===b.id?'act ':'') + (b.connected?'live ':'') + (ms?'msel':'') + '" data-id="' + b.id + '">' +
      '<input type="checkbox" class="bi-cb" data-id="' + b.id + '" ' + (ms?'checked':'') + ' title="Select">' +
      '<span class="bi-name" data-id="' + b.id + '">#' + b.id + ' ' + esc(b.name||'?') + '</span>' +
      '<span class="bi-r">' + tags +
      '<button class="inv-btn" data-id="' + b.id + '" title="Inventory">⊞</button>' +
      '<span class="bi-dot ' + (b.connected?'on':'off') + '"></span></span></div>';
  }
  el.innerHTML = parts.join('');
  el.querySelectorAll('.bi-cb').forEach(cb => {
    cb.onclick = e => {
      e.stopPropagation();
      const id = parseInt(cb.dataset.id);
      if (cb.checked) multiSelectedBots.add(id); else multiSelectedBots.delete(id);
      renderBots();
    };
  });
  el.querySelectorAll('.bi-name').forEach(e => {
    e.onclick = ev => {
      ev.stopPropagation();
      const id = parseInt(e.dataset.id);
      if (activeBotId === id) activeBotId = null;
      else { activeBotId = id; lastViewedBotId = id; socket.emit('bot:requestStats', id); }
      renderBots(); updateBC(); refreshSys(); updateCmdPlaceholder();
    };
  });
  el.querySelectorAll('.inv-btn').forEach(e => {
    e.onclick = ev => {
      ev.stopPropagation();
      const id = parseInt(e.dataset.id);
      activeBotId = id; lastViewedBotId = id;
      renderBots(); updateBC(); updateCmdPlaceholder(); openInv(id);
    };
  });
}

// ─── UI UPDATE ────────────────────────────────────────────────────────────────

function updateUI() {
  let any = false, cnt = 0;
  for (let i = 0; i < botList.length; i++) { if (botList[i].connected) { any = true; cnt++; } }
  const sb = $('statusBadge');
  if (any) {
    sb.classList.add('on'); sb.querySelector('.stxt').textContent = cnt + ' Online';
    $('chatInput').disabled = false; $('btnSend').disabled = false;
  } else {
    sb.classList.remove('on'); sb.querySelector('.stxt').textContent = 'Offline';
    $('chatInput').disabled = true; $('btnSend').disabled = true;
  }
}

// ─── PLAYERS ─────────────────────────────────────────────────────────────────

function renderPlayers(p) {
  const botNames = new Set(botList.map(b => b.name && b.name.toLowerCase()).filter(Boolean));
  const filtered = p.filter(x => !botNames.has(x.name.toLowerCase()));
  $('playerCount').textContent = filtered.length;
  const el = $('playerList');
  if (!filtered.length) { el.innerHTML = '<div class="nil">No players</div>'; return; }
  el.innerHTML = filtered.map(x =>
    '<div class="pl ' + (x.isLeader?'ld':'') + '" data-n="' + esc(x.name) + '">' +
    '<div class="av">' + x.name.charAt(0).toUpperCase() + '</div>' +
    '<div class="pi"><div class="pn">' + esc(x.name) + '</div>' +
    '<div class="ps ' + (x.inRange?'on':'') + '">' + (x.inRange?'Near':'Far') + '</div></div>' +
    (x.isLeader ? '<span class="ld-i">★</span>' : '') + '</div>'
  ).join('');
  el.querySelectorAll('.pl').forEach(e => { e.onclick = () => { $('leaderInput').value = e.dataset.n; }; });
}

// ─── CHAT ─────────────────────────────────────────────────────────────────────

function addChat(d) {
  const c = $('chatMessages'), nil = c.querySelector('.nil');
  if (nil) nil.remove();
  const div = document.createElement('div');
  const isAI = d.isAI;
  div.className = 'm ' + (isAI ? 'm-ai' : (d.type === 'outgoing' ? 'mo' : 'mi'));
  let sc = '';
  if (d.sender) {
    if (isAI) sc = 's-ai';
    else {
      const sl = d.sender.toLowerCase();
      for (let i = 0; i < leaders.length; i++) { if (leaders[i].toLowerCase() === sl) { sc = 's-leader'; break; } }
      if (!sc) { for (let i = 0; i < botList.length; i++) { if (botList[i].name && botList[i].name.toLowerCase() === sl) { sc = 's-bot'; break; } } }
    }
  }
  const text = esc(d.content || d.raw || '');
  const time = d.timestamp ? '<span class="chat-time">' + d.timestamp + '</span>' : '';
  div.innerHTML = d.sender ? '<span class="chat-sender ' + sc + '">' + esc(d.sender) + ':</span> ' + text + ' ' + time : text + ' ' + time;
  c.appendChild(div);
  c.scrollTop = c.scrollHeight;
  while (c.childElementCount > 150) c.removeChild(c.firstChild);
}

// ─── SYSTEM MESSAGES ──────────────────────────────────────────────────────────

function addSysMsg(d) {
  if (!sysMsgStore[d.id]) sysMsgStore[d.id] = [];
  const arr = sysMsgStore[d.id];
  arr.push(d);
  if (arr.length > 100) arr.shift();
  if (d.id !== (getStatsBotId() || 1)) return;
  appendSys(d);
}

function appendSys(d) {
  const c = $('systemMessages'), nil = c.querySelector('.nil');
  if (nil) nil.remove();
  const div = document.createElement('div');
  div.className = 'sys-msg';
  div.innerHTML = (botList.length > 1 ? '<span class="sys-bid">[#' + d.id + ']</span> ' : '') +
    esc(d.raw) + '<span class="sys-time">' + (d.timestamp||'') + '</span>';
  c.appendChild(div);
  c.scrollTop = c.scrollHeight;
  while (c.childElementCount > 100) c.removeChild(c.firstChild);
}

function refreshSys() {
  const c = $('systemMessages');
  c.innerHTML = '';
  const msgs = sysMsgStore[getStatsBotId() || 1] || [];
  if (!msgs.length) { c.innerHTML = '<div class="nil">No system messages</div>'; return; }
  for (let i = 0; i < msgs.length; i++) appendSys(msgs[i]);
}

// ─── CONSOLE ─────────────────────────────────────────────────────────────────

function addLog(m, t, ts) {
  const c = $('consoleMessages'), div = document.createElement('div');
  div.className = 'lg';
  div.innerHTML = '<span class="lt">' + (ts||new Date().toLocaleTimeString()) + '</span>' +
    '<span class="ll ' + (t||'info') + '">' + (t||'info') + '</span>' +
    '<span class="lx">' + esc(m) + '</span>';
  c.appendChild(div);
  c.scrollTop = c.scrollHeight;
  while (c.childElementCount > 150) c.removeChild(c.firstChild);
}

// ─── INVENTORY ───────────────────────────────────────────────────────────────

function initInv() {
  $('inventoryGrid').innerHTML = ''; $('hotbarGrid').innerHTML = '';
  for (let i = 9; i <= 35; i++) $('inventoryGrid').appendChild(mkSl(i));
  for (let i = 36; i <= 44; i++) $('hotbarGrid').appendChild(mkSl(i));
  setupSp();
}

function mkSl(i) {
  const el = document.createElement('div');
  el.className = 'sl'; el.dataset.slot = i; el.draggable = true;
  el.onclick = () => { if (i >= 36 && i <= 44) socket.emit('bot:selectSlot', { id: activeBotId, slot: i }); };
  el.oncontextmenu = e => { e.preventDefault(); e.stopPropagation(); showCtx(e, i); };
  el.ondragstart = () => { dragSlot = i; el.classList.add('drg'); };
  el.ondragend = () => { el.classList.remove('drg'); dragSlot = null; document.querySelectorAll('.ovr').forEach(x => x.classList.remove('ovr')); };
  el.ondragover = e => { e.preventDefault(); el.classList.add('ovr'); };
  el.ondragleave = () => el.classList.remove('ovr');
  el.ondrop = e => { e.preventDefault(); el.classList.remove('ovr'); if (dragSlot !== null && dragSlot !== i) socket.emit('bot:moveItem', { id: activeBotId, from: dragSlot, to: i }); };
  return el;
}

function setupSp() {
  document.querySelectorAll('.sp2').forEach(el => {
    el.ondragover = e => { e.preventDefault(); el.classList.add('over'); };
    el.ondragleave = () => el.classList.remove('over');
    el.ondrop = e => { e.preventDefault(); el.classList.remove('over'); if (dragSlot !== null) socket.emit('bot:moveItem', { id: activeBotId, from: dragSlot, to: +el.dataset.slot }); };
    el.oncontextmenu = e => { e.preventDefault(); e.stopPropagation(); showCtx(e, +el.dataset.slot); };
  });
}

function renderInv() {
  if (!inv) return;
  const { slots, armor, offhand, selectedSlot: sel } = inv;
  for (let i = 0; i < slots.length; i++) {
    const item = slots[i], el = document.querySelector('.sl[data-slot="' + item.slot + '"]');
    if (!el) continue;
    if (item.empty) { el.innerHTML = ''; el.classList.remove('has'); el.title = ''; }
    else {
      const n = (item.name||'').split('_').pop();
      el.innerHTML = '<span>' + n + '</span>' + (item.count > 1 ? '<span class="ct">' + item.count + '</span>' : '');
      el.classList.add('has');
      el.title = (item.displayName||item.name) + ' x' + item.count;
    }
    el.classList.toggle('sel', item.slot >= 36 && item.slot <= 44 && (item.slot-36) === sel);
  }
  for (let i = 0; i < armor.length; i++) {
    const item = armor[i], el = document.querySelector('.sp2[data-slot="' + item.slot + '"]');
    if (el) { el.classList.toggle('has', !item.empty); el.title = item.empty ? item.type : (item.displayName||item.name); }
  }
  const oe = document.querySelector('.sp2.off2');
  if (oe && offhand) { oe.classList.toggle('has', !offhand.empty); oe.title = offhand.empty ? 'Offhand' : (offhand.displayName||offhand.name) + ' x' + offhand.count; }
}

function showCtx(e, i) {
  const item = findItem(i);
  if (!item || item.empty) { hideCtx(); return; }
  selSlot = i;
  const c = $('contextMenu');
  c.style.left = Math.min(e.clientX, innerWidth-90) + 'px';
  c.style.top = Math.min(e.clientY, innerHeight-150) + 'px';
  c.classList.add('show');
}

function hideCtx() { $('contextMenu').classList.remove('show'); selSlot = null; }
document.addEventListener('click', hideCtx);

$('contextMenu').querySelectorAll('.ci').forEach(el => {
  el.onclick = e => {
    e.stopPropagation();
    if (selSlot === null) return;
    const a = el.dataset.action;
    const m = { 'equip-hand':'hand', 'equip-offhand':'offhand', 'equip-head':'head', 'equip-torso':'torso', 'equip-legs':'legs', 'equip-feet':'feet' };
    if (m[a]) socket.emit('bot:equipItem', { id: activeBotId, slot: selSlot, destination: m[a] });
    else if (a === 'drop') socket.emit('bot:dropItem', { id: activeBotId, slot: selSlot });
    hideCtx();
  };
});

function findItem(i) {
  if (!inv) return null;
  for (let j = 0; j < inv.slots.length; j++) if (inv.slots[j].slot === i) return inv.slots[j];
  for (let j = 0; j < inv.armor.length; j++) if (inv.armor[j].slot === i) return inv.armor[j];
  return inv.offhand && inv.offhand.slot === i ? inv.offhand : null;
}

// ─── INIT ─────────────────────────────────────────────────────────────────────

updateUI();
renderLeaders();
renderGroups();
updateCmdPlaceholder();
updateAutoSavePill();
updateAIUI();
renderSpamUI();
renderAutoRules();
renderBlacklist();
renderBlockedMessages();
