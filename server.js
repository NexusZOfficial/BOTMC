'use strict';

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { execFile } = require('child_process');
const BotManager = require('./bot');
const memory = require('./memory');
const Vec3 = require('vec3');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 20000, pingTimeout: 15000,
  maxHttpBufferSize: 1e6, perMessageDeflate: false, httpCompression: false
});
app.use(express.static(path.join(__dirname, 'public')));

const bots = {};
let connectQueue = [], isConnecting = false, killed = false, queueStopped = false;
let settings = {
  joinDelay: 10000, commandDelay: 1000, guardRadius: 10,
  guardCenter: 'bot', spamBypass: 0, viewDistance: 2
};
let leaderConfigs = {
  'feast7676': { name:'Feast7676', prefix:'#', debug:false, assignedBots:[], assignedGroups:[] }
};
let botGroups = [];
let webhookState = { enabled: false, url: '' };

let chatAutomations = [];
let blacklistedPlayers = new Set();
let blockedMessages = [];

const GROQ_API_KEY = process.env.GROQ_API_KEY || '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';

const AI_MODELS = [
  { id:'groq-llama3-8b',   name:'Groq llama-3.1-8b-instant',    provider:'groq', model:'llama-3.1-8b-instant',    rateLimitedUntil:0, errors:0 },
  { id:'groq-llama3-70b',  name:'Groq llama-3.3-70b-versatile', provider:'groq', model:'llama-3.3-70b-versatile', rateLimitedUntil:0, errors:0 },
  { id:'groq-mixtral',     name:'Groq Mixtral-8x7b',             provider:'groq', model:'mixtral-8x7b-32768',      rateLimitedUntil:0, errors:0 },
  { id:'groq-gemma2',      name:'Groq Gemma2-9b',                provider:'groq', model:'gemma2-9b-it',            rateLimitedUntil:0, errors:0 }
];

function pickModel() {
  const now = Date.now();
  for (const m of AI_MODELS) {
    if (m.rateLimitedUntil > now) continue;
    if (m.errors >= 5) continue;
    return m;
  }
  return AI_MODELS.reduce((a, b) => a.rateLimitedUntil < b.rateLimitedUntil ? a : b);
}

let aiConfig = {
  enabled: false, botId: null,
  prompt: 'You are a Minecraft player. Be casual, witty, human. Never admit being AI or bot.',
  rules: '', info: '', accessMode: 'public',
  delay: 300, cooldown: 2500, maxLen: 90, memory: 10
};
let aiLastAt = 0;
let aiActionRunning = false;
let aiActionAbortFlag = false;

function resetAIState() { aiActionRunning = false; aiActionAbortFlag = false; }

function callGroq(model, messages) {
  return new Promise(resolve => {
    const key = GROQ_API_KEY;
    if (!key) return resolve({ ok: false, reply: null, rateLimited: false });
    const body = JSON.stringify({ model: model.model, messages, temperature: 0.75, max_tokens: 500 });
    let done = false;
    const finish = (ok, reply, rateLimited, retryAfter) => { if (!done) { done = true; resolve({ ok, reply, rateLimited, retryAfter }); } };
    const timeout = setTimeout(() => finish(false, null, false), 14000);
    execFile('curl', [
      '-s', '--max-time', '12',
      'https://api.groq.com/openai/v1/chat/completions',
      '-H', 'Content-Type: application/json',
      '-H', 'Authorization: Bearer ' + key,
      '-d', body
    ], { timeout: 13000 }, (error, stdout) => {
      clearTimeout(timeout);
      if (error) { return finish(false, null, false); }
      try {
        const json = JSON.parse(stdout);
        if (json.error) {
          const isRL = json.error.code === 'rate_limit_exceeded' || (json.error.message||'').includes('rate_limit');
          const retryAfter = isRL ? (parseFloat((json.error.message||'').match(/try again in (\d+(?:\.\d+)?)s/)?.[1] || 30)) : 0;
          return finish(false, null, isRL, retryAfter);
        }
        const reply = String((json.choices?.[0]?.message?.content) || '').trim();
        finish(true, reply || null, false);
      } catch(e) { finish(false, null, false); }
    });
  });
}

async function groqChat(messages) {
  for (let attempt = 0; attempt < AI_MODELS.length; attempt++) {
    const model = pickModel();
    const result = await callGroq(model, messages);
    if (result.ok && result.reply) { model.errors = 0; return result.reply; }
    if (result.rateLimited) {
      model.rateLimitedUntil = Date.now() + (result.retryAfter || 30) * 1000;
      emitModelStatus(); continue;
    }
    model.errors++;
  }
  return null;
}

function emitModelStatus() {
  if (!aiConfig.enabled) return;
  const now = Date.now();
  io.emit('ai:modelStatus', AI_MODELS.map(m => ({
    id: m.id, name: m.name,
    available: m.rateLimitedUntil <= now && m.errors < 5,
    rateLimited: m.rateLimitedUntil > now,
    errors: m.errors
  })));
}
setInterval(emitModelStatus, 10000);

function cleanChatLine(text, maxLen) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (/^DO\s*:/i.test(t)) return '';
  if (/^ACTION\s*:/i.test(t)) return '';
  if (/^\[.*\]$/.test(t)) return '';
  if (/^(Note|System|Internal|Think|Step)\s*:/i.test(t)) return '';
  if (/^---/.test(t)) return '';
  if (/(api.?key|token|server\.js|bot\.js|source.?code|password|database|secret|groq|openai)/i.test(t)) return 'I cant answer that.';
  if (t.length > maxLen) {
    t = t.slice(0, maxLen);
    const cut = t.lastIndexOf(' ');
    if (cut > 20) t = t.slice(0, cut);
    t += '...';
  }
  return t;
}

function isAIAccessAllowed(sender, bot) {
  if (aiConfig.accessMode === 'public') return true;
  if (!bot) return false;
  const clean = bot.cleanUsername(sender);
  if (!clean) return false;
  const lo = clean.toLowerCase();
  for (const k in leaderConfigs) if (leaderConfigs[k].name.toLowerCase() === lo) return true;
  return false;
}

async function executeAIAction(bot, actionStr, sender) {
  if (!bot || !bot.isConnected()) return { ok: false, msg: 'Not connected' };
  if (aiActionAbortFlag) return { ok: false, msg: 'Aborted' };
  const raw = actionStr.trim();
  if (!raw) return { ok: false, msg: 'Empty action' };
  try {
    if (raw.startsWith('/')) { bot.bot.chat(raw); return { ok: true, msg: 'Sent: ' + raw }; }
    const parts = raw.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const rest = parts.slice(1).join(' ');
    const restParts = parts.slice(1);
    switch (cmd) {
      case 'forward': case 'back': case 'left': case 'right': {
        const dur = Math.min(Math.max(parseInt(restParts[0]) || 1000, 200), 15000);
        bot.bot.setControlState(cmd, true);
        if (cmd === 'forward' || cmd === 'back') bot.bot.setControlState('sprint', true);
        await bot.sleep(dur);
        try { bot.bot.clearControlStates(); } catch(e) {}
        return { ok: true, msg: 'Moved ' + cmd + ' ' + dur + 'ms' };
      }
      case 'jump': { bot.jump(); return { ok: true, msg: 'Jumped' }; }
      case 'stop': { bot.softStop(); return { ok: true, msg: 'Stopped' }; }
      case 'goto': case 'go': case 'move': {
        if (restParts.length >= 3 && !isNaN(restParts[0]) && !isNaN(restParts[1]) && !isNaN(restParts[2])) {
          return await aiGotoCoords(bot, parseInt(restParts[0]), parseInt(restParts[1]), parseInt(restParts[2]));
        }
        if (rest) {
          bot.softStop();
          const found = await bot.findBlock(rest);
          if (!found) return { ok: false, msg: 'No ' + rest + ' nearby' };
          bot.isMoving = true; bot.goto(found.position, false);
          const start = Date.now();
          while (Date.now() - start < 8000 && !aiActionAbortFlag && bot.isConnected() && bot._gotoTarget) await bot.sleep(400);
          bot.stopGoto(); bot.isMoving = false;
          return { ok: true, msg: 'Went to ' + rest };
        }
        return { ok: false, msg: 'Need coords or block name' };
      }
      case 'come': case 'here': {
        const target = rest || sender, resolved = bot._rp(target);
        if (!resolved) return { ok: false, msg: target + ' not found' };
        const p = bot.bot.players[resolved];
        if (!p || !p.entity) return { ok: false, msg: target + ' not in range' };
        bot.softStop(); bot.isMoving = true; bot.goto(p.entity.position, false);
        const start = Date.now();
        while (Date.now() - start < 12000 && !aiActionAbortFlag && bot.isConnected()) {
          await bot.sleep(400);
          const pp = bot.bot.players[resolved];
          if (!pp || !pp.entity) break;
          if (bot.dSq(bot.bot.entity.position, pp.entity.position) < 9) break;
        }
        bot.stopGoto(); bot.isMoving = false;
        return { ok: true, msg: 'Went to ' + resolved };
      }
      case 'follow': {
        const target = rest || sender;
        bot.softStop(); bot.cmdFollow('DashboardLeader', [target]);
        if (!bot.followingPlayer) return { ok: false, msg: target + ' not found' };
        const start = Date.now();
        while (Date.now() - start < 30000 && !aiActionAbortFlag && bot.isConnected() && bot.followingPlayer) await bot.sleep(500);
        if (!aiActionAbortFlag) bot.stopFollowing();
        return { ok: true, msg: 'Followed ' + target };
      }
      case 'pvp': case 'fight': {
        const target = rest || sender;
        bot.startPVP(target);
        return { ok: true, msg: 'PVP vs ' + target };
      }
      case 'stoppvp': { bot.stopPVP(); return { ok: true, msg: 'PVP stopped' }; }
      case 'attack': case 'chase': {
        if (rest) {
          const resolved = bot._rp(rest);
          if (resolved) {
            bot.softStop(); bot.startChase(resolved);
            const start = Date.now();
            while (Date.now() - start < 10000 && !aiActionAbortFlag && bot.isConnected() && bot.chaseTarget) await bot.sleep(400);
            if (!aiActionAbortFlag) bot.stopChase();
            return { ok: true, msg: 'Attacked ' + resolved };
          }
        }
        return { ok: false, msg: 'Need target' };
      }
      case 'guard': {
        const r = parseFloat(restParts[0]) || 10;
        bot.softStop(); bot.startGuard('DashboardLeader', r);
        const start = Date.now();
        while (Date.now() - start < 20000 && !aiActionAbortFlag && bot.isConnected() && bot.guarding) await bot.sleep(500);
        if (!aiActionAbortFlag) bot.stopGuard();
        return { ok: true, msg: 'Guarded' };
      }
      case 'equip': {
        const destMap = { hand:'hand', offhand:'off-hand', 'off-hand':'off-hand', head:'head', helmet:'head', chest:'torso', chestplate:'torso', torso:'torso', legs:'legs', leggings:'legs', feet:'feet', boots:'feet' };
        const lastWord = restParts[restParts.length - 1]?.toLowerCase();
        const destination = destMap[lastWord] || 'hand';
        const itemName = destMap[lastWord] ? restParts.slice(0, -1).join(' ') : rest;
        if (!itemName) return { ok: false, msg: 'Need item name' };
        const ok = await bot.equipItemByName(itemName, destination);
        return ok ? { ok: true, msg: 'Equipped ' + itemName } : { ok: false, msg: itemName + ' not in inventory' };
      }
      case 'gear': {
        const w = bot.detectWeapons();
        if (w.sword) await bot._equipToHand(w.sword);
        if (w.totem) await bot._equipToOffhand(w.totem);
        else if (w.shield) await bot._equipToOffhand(w.shield);
        return { ok: true, msg: 'Geared up' };
      }
      case 'eat': { await bot.eat(); return { ok: true, msg: 'Ate' }; }
      case 'drop': { if (!rest || rest === 'all') { await bot.dropAll(); return { ok: true, msg: 'Dropped all' }; } bot.dropItem(36 + (bot.bot.quickBarSlot||0)); return { ok: true, msg: 'Dropped item' }; }
      case 'farm': {
        const blockName = rest.replace(/ /g, '_') || 'oak_log';
        if (!bot.mcData) return { ok: false, msg: 'Not ready' };
        const ids = bot.findBlockIds(blockName);
        if (!ids.length) return { ok: false, msg: 'Unknown block: ' + blockName };
        bot.softStop(); await bot.sleep(100); bot.startFarming(blockName);
        const start = Date.now();
        while (Date.now() - start < 45000 && bot.farming && !aiActionAbortFlag && bot.isConnected()) await bot.sleep(1000);
        const mined = bot.farmStats ? bot.farmStats.mined : 0;
        if (!aiActionAbortFlag) bot.stopFarming();
        return { ok: true, msg: 'Farmed ' + mined + 'x ' + blockName };
      }
      case 'mobfarm': {
        const mode = (restParts[0] && restParts[0].toUpperCase() === 'N') ? 'static' : 'move';
        bot.softStop(); await bot.sleep(100); bot.startMobFarm(mode);
        const start = Date.now();
        while (Date.now() - start < 25000 && !aiActionAbortFlag && bot.isConnected() && bot.mobFarming) await bot.sleep(500);
        if (!aiActionAbortFlag) bot.stopMobFarm();
        return { ok: true, msg: 'Mob farmed' };
      }
      case 'look': case 'status': {
        const info = bot.getNearbyInfo();
        const inv = bot.getDetailedInventoryDescription();
        const pos = bot.getPosition();
        return { ok: true, msg: 'Pos:' + pos.x + ',' + pos.y + ',' + pos.z + ' HP:' + (bot.getHealth()|0) + ' Food:' + (bot.getFood()|0) + '. ' + info + '. ' + inv };
      }
      case 'find': {
        if (!rest) return { ok: false, msg: 'Need block name' };
        const block = await bot.findBlock(rest);
        if (block) return { ok: true, msg: 'Found ' + block.name + ' at ' + block.position.x + ',' + block.position.y + ',' + block.position.z };
        return { ok: false, msg: 'No ' + rest + ' nearby' };
      }
      case 'use': { await bot.useItem(); return { ok: true, msg: 'Used item' }; }
      case 'wait': case 'sleep': {
        const ms = Math.min(parseInt(restParts[0]) || 2000, 30000);
        await bot.sleep(ms);
        return { ok: true, msg: 'Waited ' + (ms/1000).toFixed(1) + 's' };
      }
      case 'say': case 'chat': {
        if (rest) { bot.sendChat(rest); return { ok: true, msg: 'Said: ' + rest }; }
        return { ok: false, msg: 'Nothing to say' };
      }
      case 'remember': {
        const eqIdx = rest.indexOf('=');
        if (eqIdx === -1) { memory.setMemory(bot.id, 'note_' + Date.now(), rest, '', 'general'); return { ok: true, msg: 'Remembered: ' + rest }; }
        const keyPart = rest.slice(0, eqIdx).trim(), value = rest.slice(eqIdx + 1).trim();
        let player = '', key = keyPart;
        if (keyPart.toLowerCase().startsWith('about ')) {
          const afterAbout = keyPart.slice(6).trim(), spaceIdx = afterAbout.indexOf(' ');
          if (spaceIdx !== -1) { player = afterAbout.slice(0, spaceIdx); key = afterAbout.slice(spaceIdx + 1).trim(); }
          else { player = afterAbout; key = 'note'; }
        }
        memory.setMemory(bot.id, key, value, player, 'general');
        return { ok: true, msg: 'Remembered: ' + key + '=' + value };
      }
      case 'forget': {
        let player = '', key = rest;
        if (rest.toLowerCase().startsWith('about ')) {
          const afterAbout = rest.slice(6).trim(), spaceIdx = afterAbout.indexOf(' ');
          if (spaceIdx !== -1) { player = afterAbout.slice(0, spaceIdx); key = afterAbout.slice(spaceIdx + 1).trim(); }
          else { player = afterAbout; key = ''; }
        }
        if (key) { memory.deleteMemory(bot.id, key, player); return { ok: true, msg: 'Forgot: ' + key }; }
        return { ok: false, msg: 'Need key' };
      }
      case 'profile': {
        const target = restParts[0];
        if (!target) return { ok: false, msg: 'Need player name' };
        const profileRest = restParts.slice(1).join(' ');
        const tm = profileRest.match(/trust\s*=\s*(-?\d+)/i);
        const nm = profileRest.match(/notes\s*=\s*(.+)/i);
        memory.upsertProfile(bot.id, target, nm?nm[1].trim():undefined, tm?parseInt(tm[1]):undefined);
        return { ok: true, msg: 'Profile updated: ' + target };
      }
      default: {
        bot.bot.chat('/' + raw);
        return { ok: true, msg: 'Sent: /' + raw };
      }
    }
  } catch(e) {
    return { ok: false, msg: 'Error: ' + (e.message || '').slice(0, 80) };
  }
}

async function aiGotoCoords(bot, tx, ty, tz) {
  if (!bot.isConnected()) return { ok: false, msg: 'Not connected' };
  const target = new Vec3(tx, ty, tz);
  const startPos = bot.bot.entity.position.clone();
  const totalDist = Math.sqrt(bot.dSq(startPos, target));
  bot.softStop(); bot.isMoving = true; bot.goto(target, false);
  const timeout = Math.max(15000, Math.min(totalDist * 200, 300000));
  const start = Date.now();
  let lastDist = totalDist, stuckCount = 0;
  while (Date.now() - start < timeout && !aiActionAbortFlag && bot.isConnected()) {
    await bot.sleep(1000);
    if (!bot.isConnected()) break;
    const cd = Math.sqrt(bot.dSq(bot.bot.entity.position, target));
    if (cd < 3) { bot.stopGoto(); bot.isMoving = false; return { ok: true, msg: 'Arrived at ' + tx + ',' + ty + ',' + tz }; }
    if (Math.abs(cd - lastDist) < 1) { stuckCount++; if (stuckCount > 8) { bot.stopGoto(); bot.jump(); await bot.sleep(500); if (aiActionAbortFlag || !bot.isConnected()) break; bot.goto(target, false); stuckCount = 0; } }
    else stuckCount = 0;
    lastDist = cd;
    if (!bot._gotoTarget && !aiActionAbortFlag) bot.goto(target, false);
  }
  bot.stopGoto(); bot.isMoving = false;
  const fp = bot.getPosition();
  return { ok: true, msg: 'At ' + fp.x + ',' + fp.y + ',' + fp.z };
}

async function runAIActions(bot, botId, actionLines, sender) {
  if (aiActionRunning) {
    aiActionAbortFlag = true;
    let w = 0;
    while (aiActionRunning && w < 20) { await new Promise(r => setTimeout(r, 100)); w++; }
  }
  aiActionRunning = true; aiActionAbortFlag = false;
  bot.aiTaskRunning = true; bot.aiTaskAbort = false;
  try {
    for (const action of actionLines) {
      if (aiActionAbortFlag || !bot.isConnected()) break;
      io.emit('ai:log', { sender: 'SYSTEM', message: 'â†’ ' + action, type: 'ai' });
      const result = await executeAIAction(bot, action, sender);
      io.emit('ai:log', { sender: 'SYSTEM', message: (result.ok ? 'âœ“' : 'âœ—') + ' ' + result.msg, type: result.ok ? 'ai' : 'error' });
      if (aiActionAbortFlag) break;
      await new Promise(r => setTimeout(r, 300));
    }
  } catch(e) {
    io.emit('ai:log', { sender: 'SYSTEM', message: 'Error: ' + e.message, type: 'error' });
  } finally {
    bot.aiTaskRunning = false;
    aiActionRunning = false;
  }
}

function parseAIResponse(rawReply) {
  const chatLines = [], actionLines = [];
  if (!rawReply) return { chatLines, actionLines };
  const lines = rawReply.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/^DO\s*:/i.test(line)) { const action = line.replace(/^DO\s*:\s*/i, '').trim(); if (action) actionLines.push(action); continue; }
    if (/^ACTION\s*:/i.test(line)) { const action = line.replace(/^ACTION\s*:\s*/i, '').trim(); if (action) actionLines.push(action); continue; }
    const doInlineMatch = line.match(/^(.*?)\bDO\s*:\s*(.+)$/i);
    if (doInlineMatch && doInlineMatch[2]) { const cp = doInlineMatch[1].trim(); const ap = doInlineMatch[2].trim(); if (cp) chatLines.push(cp); if (ap) actionLines.push(ap); continue; }
    if (/^\[.*\]$/.test(line)) continue;
    if (/^(Note|System|Internal|Think|Step|Context)\s*:/i.test(line)) continue;
    if (/^---+$/.test(line)) continue;
    chatLines.push(line);
  }
  return { chatLines, actionLines };
}

async function handleAIChat(botId, sender, question) {
  if (!aiConfig.enabled || aiConfig.botId !== botId) return;
  const bot = bots[botId];
  if (!bot || !bot.isConnected()) return;
  if (!isAIAccessAllowed(sender, bot)) return;
  if (bot.isBlacklisted(sender)) return;
  const now = Date.now();
  if (now - aiLastAt < aiConfig.cooldown) return;
  const q = String(question || '').replace(/\s+/g, ' ').trim();
  if (!q) return;
  if (/^stop$/i.test(q)) {
    aiActionAbortFlag = true; bot.stopAITask(); aiActionRunning = false;
    bot.sendChat('ok stopped');
    io.emit('ai:log', { sender, message: q, type: 'user' });
    io.emit('ai:log', { sender: bot.botUsername, message: 'Stopped', type: 'ai' });
    return;
  }
  aiLastAt = now;
  io.emit('ai:log', { sender, message: q, type: 'user' });
  memory.upsertProfile(botId, sender, undefined, undefined);
  try {
    await new Promise(r => setTimeout(r, aiConfig.delay));
    if (!bot.isConnected()) return;
    const pos = bot.getPosition(), hp = bot.getHealth()|0, food = bot.getFood()|0;
    const nearbyInfo = bot.getNearbyInfo(), invDesc = bot.getDetailedInventoryDescription();
    const profile = memory.getProfile(botId, sender);
    const profileStr = profile ? 'trust=' + profile.trust + (profile.notes ? ', notes=' + profile.notes : '') : 'no profile yet';
    const busyStr = bot.pvpActive ? 'PVP vs ' + bot.pvpTarget
      : bot.farming ? 'Farming ' + bot.farmBlockName
      : bot.followingPlayer ? 'Following ' + bot.followingPlayer
      : bot.guarding ? 'Guarding'
      : bot.chaseTarget ? 'Chasing ' + bot.chaseTarget
      : bot.mobFarming ? 'Mob farming'
      : bot.roaming ? 'Roaming'
      : aiActionRunning ? 'Executing task'
      : 'Idle';
    const memCtx = memory.buildMemoryContext(botId, sender, 15, aiConfig.memory);
    let sysPrompt = `You are ${bot.botUsername}, a Minecraft player. You talk casually like a real player.

${aiConfig.prompt ? 'PERSONALITY: ' + aiConfig.prompt : ''}
${aiConfig.rules ? 'RULES:\n' + aiConfig.rules : ''}
${aiConfig.info ? 'KNOWLEDGE:\n' + aiConfig.info : ''}
${memCtx ? memCtx : ''}

=== YOUR STATUS ===
Name: ${bot.botUsername}
Position: ${pos.x}, ${pos.y}, ${pos.z}
HP: ${hp}/20  Food: ${food}/20
State: ${busyStr}
Player ${sender} profile: ${profileStr}

=== YOUR INVENTORY ===
${invDesc}

=== NEARBY ===
${nearbyInfo || 'Nothing nearby'}

=== OUTPUT FORMAT ===
TYPE 1 â€” CHAT: Just write normal text.
TYPE 2 â€” ACTIONS: Start line with "DO: " followed by action.
NEVER mix DO: into a chat line. Always put DO: on its own line.

=== ACTIONS ===
DO: goto <x> <y> <z>  |  DO: goto <blockname>
DO: come <player>  |  DO: follow <player>
DO: forward/back/left/right <ms>  |  DO: jump  |  DO: stop
DO: pvp <player>  |  DO: stoppvp  |  DO: attack <player>
DO: guard <radius>  |  DO: farm <block>  |  DO: mobfarm
DO: gear  |  DO: equip <item> [hand/offhand/head/chest/legs/feet]
DO: eat  |  DO: drop [all]  |  DO: slot <1-9>
DO: look  |  DO: find <block>  |  DO: wait <ms>
DO: say <text>  |  DO: remember <key> = <value>
DO: forget <key>  |  DO: profile <player> trust=<-5..5>
DO: /<slash command>

Talking to: ${sender}`;

    const convHistory = memory.getConversations(botId, sender, aiConfig.memory);
    const messages = [{ role: 'system', content: sysPrompt }];
    if (convHistory.length) messages.push(...convHistory);
    messages.push({ role: 'user', content: sender + ': ' + q });
    const rawReply = await groqChat(messages);
    if (!rawReply) { bot.sendChat('hmm'); return; }
    if (!bot.isConnected()) return;
    const { chatLines, actionLines } = parseAIResponse(rawReply);
    const sentMessages = [];
    for (const line of chatLines) {
      const cleaned = cleanChatLine(line, aiConfig.maxLen);
      if (cleaned) sentMessages.push(cleaned);
    }
    if (!sentMessages.length && !actionLines.length) sentMessages.push('hmm');
    for (let i = 0; i < sentMessages.length; i++) {
      if (!bot.isConnected()) break;
      if (i > 0) await bot.sleep(400 + Math.random() * 400);
      bot.sendChat(sentMessages[i]);
      io.emit('ai:log', { sender: bot.botUsername, message: sentMessages[i], type: 'ai' });
      io.emit('chat', { id: botId, raw: sentMessages[i], sender: bot.botUsername, content: sentMessages[i], type: 'outgoing', timestamp: new Date().toLocaleTimeString(), isAI: true });
    }
    memory.addConversation(botId, sender, 'user', sender + ': ' + q);
    memory.addConversation(botId, sender, 'assistant', sentMessages.join(' ') || '(action only)');
    if (actionLines.length > 0 && bot.isConnected()) runAIActions(bot, botId, actionLines, sender);
  } catch(e) {
    io.emit('ai:log', { sender: 'SYSTEM', message: 'Error: ' + e.message, type: 'error' });
  }
}

function syncAIToBots() {
  for (const id in bots) {
    const bid = parseInt(id);
    const aiOn = aiConfig.enabled && bid === aiConfig.botId;
    bots[id].aiEnabled = aiOn;
    bots[id].aiHandler = aiOn ? handleAIChat : null;
  }
}

function syncBlacklistToBots() {
  for (const id in bots) {
    bots[id].blacklistedPlayers = blacklistedPlayers;
  }
}

function syncBlockedMessagesToBots() {
  for (const id in bots) {
    bots[id].blockedMessages = blockedMessages;
  }
}

function syncAutomationsToBots() {
  for (const id in bots) {
    bots[id].chatAutomations = chatAutomations;
  }
}

const DEDUP_SIZE = 30, recentChat = new Array(DEDUP_SIZE);
let dedupIdx = 0;
function isDuplicateChat(raw) {
  const key = raw.replace(/\s*[^\w\s]{1,20}\s*$/, '').trim();
  for (let i = 0; i < DEDUP_SIZE; i++) if (recentChat[i] === key) return true;
  recentChat[dedupIdx] = key;
  dedupIdx = (dedupIdx + 1) % DEDUP_SIZE;
  return false;
}

function getNextId() { let id = 1; while (bots[id]) id++; return id; }
function clamp(v, min, max) { return v < min ? min : v > max ? max : v; }
function generateGroupId(i) { const l = String.fromCharCode(97 + (i % 26)), n = Math.floor(i / 26); return n === 0 ? l : l + n; }
function getNextGroupId() {
  const u = new Set();
  for (let i = 0; i < botGroups.length; i++) u.add(botGroups[i].id);
  for (let i = 0; i < 676; i++) { const g = generateGroupId(i); if (!u.has(g)) return g; }
  return 'x' + Date.now();
}

function updateBotNames() {
  const n = new Set();
  for (const id in bots) n.add(bots[id].botUsername.toLowerCase());
  for (const id in bots) { bots[id].allBotNames = n; bots[id].leaderConfigs = leaderConfigs; }
}

function syncLeaders() {
  const ln = [];
  for (const k in leaderConfigs) ln.push(leaderConfigs[k].name);
  for (const id in bots) { bots[id].leaders = ln; bots[id].leaderConfigs = leaderConfigs; }
}

function syncCount() { let c = 0; for (const id in bots) c++; for (const id in bots) bots[id].totalBotCount = c; }
function getLeaderNames() { const n = []; for (const k in leaderConfigs) n.push(leaderConfigs[k].name); return n; }

let _blTimer = null;
function emitNow() { if (_blTimer) { clearTimeout(_blTimer); _blTimer = null; } io.emit('botList', getBotList()); }

function getBotList() {
  const k = Object.keys(bots), l = new Array(k.length);
  for (let i = 0; i < k.length; i++) {
    const id = parseInt(k[i]), b = bots[id];
    l[i] = {
      id, name: b.botUsername, connected: b.isConnected(),
      farming: b.farming, guarding: b.guarding, chasing: !!b.chaseTarget,
      formation: b.formation, roaming: b.roaming, mobFarming: b.mobFarming,
      takeover: b.takeover, following: b.followingPlayer,
      autoRunning: b.autoRunning, pvpActive: b.pvpActive, pvpTarget: b.pvpTarget,
      botAlias: b.botAlias || '', autoJoin: b.autoJoinEnabled,
      persistentCommand: b.persistentCommand || null
    };
  }
  return l;
}

function getAutoConfig() {
  const k = Object.keys(bots), l = new Array(k.length);
  for (let i = 0; i < k.length; i++) {
    const id = parseInt(k[i]), b = bots[id];
    l[i] = { id, name: b.botUsername, connected: b.isConnected(), steps: b.autoSteps || [], running: b.autoRunning, stepIndex: b.autoStepIndex, botAlias: b.botAlias || '' };
  }
  return l;
}

function stopQueue() { queueStopped = true; connectQueue.length = 0; isConnecting = false; emitQueueStatus(); }
function emitQueueStatus() {
  const r = connectQueue.length, qb = new Array(r);
  for (let i = 0; i < r; i++) qb[i] = { id: connectQueue[i].id, name: connectQueue[i].config.username };
  io.emit('queueStatus', { active: isConnecting && !queueStopped && r > 0, remaining: r, bots: qb });
}
function removeFromQueue(bid) { for (let i = connectQueue.length - 1; i >= 0; i--) if (connectQueue[i].id === bid) { connectQueue.splice(i, 1); break; } emitQueueStatus(); }
function addToQueue(bid) {
  if (!bots[bid] || bots[bid].isConnected()) return false;
  for (let i = 0; i < connectQueue.length; i++) if (connectQueue[i].id === bid) return false;
  connectQueue.push({ id: bid, config: { username: bots[bid].botUsername, host: bots[bid].lastHost, port: bots[bid].lastPort, version: bots[bid].lastVersion } });
  emitQueueStatus(); return true;
}
function waitForConnection(bot, timeout) {
  return new Promise(resolve => {
    if (!bot || !bot.bot) { resolve(false); return; }
    const start = Date.now(); let done = false;
    const check = setInterval(() => {
      if (done) return;
      if (!bot.bot) { done = true; clearInterval(check); resolve(false); }
      else if (bot.isConnected()) { done = true; clearInterval(check); resolve(true); }
      else if (Date.now() - start > timeout) { done = true; clearInterval(check); resolve(false); }
    }, 500);
  });
}

async function processQueue() {
  if (isConnecting || !connectQueue.length || killed || queueStopped) return;
  isConnecting = true; queueStopped = false; emitQueueStatus();
  await new Promise(r => setTimeout(r, 1000));
  while (connectQueue.length > 0 && !killed && !queueStopped) {
    const entry = connectQueue.shift(); emitQueueStatus();
    if (!bots[entry.id] || bots[entry.id].isConnected()) continue;
    try { bots[entry.id].connect(entry.config.username, entry.config.host, parseInt(entry.config.port) || 25565, entry.config.version); } catch(e) { emitNow(); continue; }
    const success = await waitForConnection(bots[entry.id], 20000); emitNow(); syncAIToBots();
    if (!success && bots[entry.id] && !bots[entry.id].isConnected()) try { bots[entry.id].cleanup(); } catch(e) {}
    if (connectQueue.length > 0 && !queueStopped && !killed) await new Promise(r => setTimeout(r, settings.joinDelay));
  }
  isConnecting = false; emitQueueStatus();
}

function createBot(config) {
  const id = getNextId(), bot = new BotManager(io, id, settings, isDuplicateChat);
  bot.botUsername = config.username;
  bot.lastHost = config.host || 'man.serveminecraft.net';
  bot.lastPort = config.port || '25565';
  bot.lastVersion = config.version || '1.21.11';
  bot.leaderConfigs = leaderConfigs;
  bot.chatAutomations = chatAutomations;
  bot.blacklistedPlayers = blacklistedPlayers;
  bot.blockedMessages = blockedMessages;
  bots[id] = bot; syncLeaders(); updateBotNames(); syncCount(); syncAIToBots(); emitNow();
  return id;
}

function removeBot(id) {
  const bid = parseInt(id);
  if (!bid || !bots[bid]) return;
  removeFromQueue(bid);
  try { bots[bid].disconnect(); } catch(e) {}
  delete bots[bid];
  for (let i = 0; i < botGroups.length; i++) { const g = botGroups[i]; if (g.botIds) { const idx = g.botIds.indexOf(bid); if (idx !== -1) g.botIds.splice(idx, 1); } }
  renumberBots(); updateBotNames(); syncCount(); syncAIToBots(); emitNow(); io.emit('botGroups', botGroups);
}

function renumberBots() {
  const entries = [];
  for (const k in bots) entries.push([parseInt(k), bots[k]]);
  entries.sort((a, b) => a[0] - b[0]);
  const o2n = {};
  for (let i = 0; i < entries.length; i++) o2n[entries[i][0]] = i + 1;
  for (const k in bots) delete bots[k];
  for (let i = 0; i < entries.length; i++) { entries[i][1].id = i + 1; bots[i + 1] = entries[i][1]; }
  for (const key in leaderConfigs) {
    const cfg = leaderConfigs[key];
    if (cfg.assignedBots && cfg.assignedBots.length) { const f = []; for (let i = 0; i < cfg.assignedBots.length; i++) { const nid = o2n[cfg.assignedBots[i]]; if (nid) f.push(nid); } cfg.assignedBots = f; }
  }
  for (let i = 0; i < botGroups.length; i++) { const g = botGroups[i]; if (g.botIds) { const nb = []; for (let j = 0; j < g.botIds.length; j++) { const nid = o2n[g.botIds[j]]; if (nid) nb.push(nid); } g.botIds = nb; } }
  if (aiConfig.botId && o2n[aiConfig.botId]) aiConfig.botId = o2n[aiConfig.botId];
}

async function forEachBot(fn) {
  const arr = [];
  for (const id in bots) if (bots[id].isConnected()) arr.push(bots[id]);
  for (let i = 0; i < arr.length; i++) {
    fn(arr[i]);
    if (i < arr.length - 1 && settings.commandDelay > 0) await new Promise(r => setTimeout(r, settings.commandDelay));
  }
}

io.on('connection', socket => {
  socket.emit('botList', getBotList());
  socket.emit('leaders', getLeaderNames());
  socket.emit('leaderConfigs', leaderConfigs);
  socket.emit('settings', settings);
  socket.emit('webhookState', webhookState);
  socket.emit('autoConfig', getAutoConfig());
  socket.emit('botGroups', botGroups);
  socket.emit('ai:state', aiConfig);
  socket.emit('chatAutomations', chatAutomations);
  socket.emit('blacklist', Array.from(blacklistedPlayers));
  socket.emit('blockedMessages', blockedMessages);
  emitQueueStatus();
  emitModelStatus();
  for (const id in bots) socket.emit('botStatus', { id: parseInt(id), connected: bots[id].isConnected(), botName: bots[id].botUsername });

  socket.on('settings:update', s => {
    if (s.joinDelay !== undefined) settings.joinDelay = clamp(parseInt(s.joinDelay) || 10000, 2000, 60000);
    if (s.commandDelay !== undefined) settings.commandDelay = clamp(parseInt(s.commandDelay) || 1000, 100, 10000);
    if (s.guardRadius !== undefined) settings.guardRadius = clamp(parseInt(s.guardRadius) || 10, 3, 50);
    if (s.guardCenter !== undefined) settings.guardCenter = s.guardCenter === 'leader' ? 'leader' : 'bot';
    if (s.spamBypass !== undefined) settings.spamBypass = clamp(parseInt(s.spamBypass) || 0, 0, 20);
    if (s.viewDistance !== undefined) settings.viewDistance = clamp(parseInt(s.viewDistance) || 2, 2, 16);
    for (const id in bots) bots[id].settings = settings;
    io.emit('settings', settings);
  });

  socket.on('armySettings:update', s => {
    for (const id in bots) {
      const b = bots[id];
      if (s.guardRadius !== undefined) b.armySettings.guardRadius = clamp(parseFloat(s.guardRadius) || 10, 1, 50);
      if (s.aggroRadius !== undefined) b.armySettings.aggroRadius = clamp(parseFloat(s.aggroRadius) || 6, 1, 30);
      if (s.circleRadius !== undefined) b.armySettings.circleRadius = clamp(parseFloat(s.circleRadius) || 4, 1, 30);
      if (s.lineSpacing !== undefined) b.armySettings.lineSpacing = clamp(parseFloat(s.lineSpacing) || 1.5, 0.5, 5);
      if (s.shoulderPerRow !== undefined) b.armySettings.shoulderPerRow = clamp(parseInt(s.shoulderPerRow) || 5, 2, 20);
      if (s.shieldPerRow !== undefined) b.armySettings.shieldPerRow = clamp(parseInt(s.shieldPerRow) || 6, 2, 20);
      if (s.takeoverRadius !== undefined) b.armySettings.takeoverRadius = clamp(parseFloat(s.takeoverRadius) || 20, 5, 60);
    }
  });

  socket.on('leader:add', name => { const key = name.toLowerCase().trim(); if (!key || leaderConfigs[key]) return; leaderConfigs[key] = { name: name.trim(), prefix: '#', debug: false, assignedBots: [], assignedGroups: [] }; syncLeaders(); io.emit('leaders', getLeaderNames()); io.emit('leaderConfigs', leaderConfigs); });
  socket.on('leader:remove', name => { const key = name.toLowerCase().trim(); if (!key || !leaderConfigs[key]) return; delete leaderConfigs[key]; syncLeaders(); io.emit('leaders', getLeaderNames()); io.emit('leaderConfigs', leaderConfigs); });
  socket.on('leader:update', data => {
    const key = data.key ? data.key.toLowerCase() : null;
    if (!key || !leaderConfigs[key]) return;
    if (data.prefix !== undefined) leaderConfigs[key].prefix = data.prefix || '#';
    if (data.debug !== undefined) leaderConfigs[key].debug = !!data.debug;
    if (data.assignedBots !== undefined) { const f = []; for (let i = 0; i < data.assignedBots.length; i++) { const bid = parseInt(data.assignedBots[i]); if (bots[bid]) f.push(bid); } leaderConfigs[key].assignedBots = f; }
    if (data.assignedGroups !== undefined) leaderConfigs[key].assignedGroups = data.assignedGroups.filter(gid => botGroups.some(g => g.id === gid));
    syncLeaders(); io.emit('leaderConfigs', leaderConfigs);
  });

  socket.on('bot:create', config => createBot(config));
  socket.on('bot:createBatch', data => { const bn = data.baseName || 'Bot'; for (let i = Math.max(1, parseInt(data.from) || 1); i <= Math.min(100, parseInt(data.to) || 1); i++) createBot({ username: bn + i, host: data.host, port: data.port, version: data.version }); });
  socket.on('bot:joinAll', () => { if (killed) return; queueStopped = false; let added = 0; for (const id in bots) if (addToQueue(parseInt(id))) added++; if (added > 0 && !isConnecting) processQueue(); });
  socket.on('bot:joinSelected', data => { if (killed || !Array.isArray(data.ids)) return; queueStopped = false; let added = 0; for (let i = 0; i < data.ids.length; i++) { const bid = parseInt(data.ids[i]); if (bid && addToQueue(bid)) added++; } if (added > 0 && !isConnecting) processQueue(); });
  socket.on('bot:addToQueue', id => { if (killed) return; const bid = parseInt(id); if (bid && addToQueue(bid) && !isConnecting) { queueStopped = false; processQueue(); } });
  socket.on('bot:stopQueue', () => stopQueue());
  socket.on('bot:removeFromQueue', id => { const bid = parseInt(id); if (bid) removeFromQueue(bid); });
  socket.on('bot:leaveAll', () => { stopQueue(); for (const id in bots) try { bots[id].disconnect(); } catch(e) {} emitNow(); });
  socket.on('bot:removeAll', () => { killed = true; stopQueue(); for (const id in bots) { try { bots[id].disconnect(); } catch(e) {} delete bots[id]; } emitNow(); killed = false; });
  socket.on('bot:kill', () => { killed = true; stopQueue(); for (const id in bots) try { bots[id].killSwitch(); bots[id].disconnect(); } catch(e) {} emitNow(); io.emit('killed', true); setTimeout(() => { killed = false; }, 1000); });
  socket.on('bot:remove', id => { const bid = parseInt(id); if (bid && bots[bid]) removeBot(bid); });
  socket.on('bot:disconnect', id => { const bid = parseInt(id); if (!bid || !bots[bid]) return; removeFromQueue(bid); try { bots[bid].disconnect(); } catch(e) {} emitNow(); });
  socket.on('bot:reconnect', data => {
    if (killed) return;
    const bid = parseInt(data.id);
    if (!bid || !bots[bid] || bots[bid].isConnected()) return;
    if (data.host) bots[bid].lastHost = data.host;
    if (data.port) bots[bid].lastPort = data.port;
    if (data.version) bots[bid].lastVersion = data.version;
    if (data.username) bots[bid].botUsername = data.username;
    if (addToQueue(bid)) { queueStopped = false; if (!isConnecting) processQueue(); }
  });
  socket.on('bot:setAlias', data => { const bid = parseInt(data.id); if (!bid || !bots[bid]) return; bots[bid].botAlias = (data.alias || '').trim(); bots[bid].alias = (data.alias || '').trim().toLowerCase(); updateBotNames(); emitNow(); io.emit('autoConfig', getAutoConfig()); });

  socket.on('bot:setAutoJoin', data => {
    const bid = parseInt(data.id);
    if (!bid || !bots[bid]) return;
    bots[bid].autoJoinEnabled = !!data.enabled;
    io.emit('botList', getBotList());
  });

  socket.on('bot:setAllAutoJoin', data => {
    for (const id in bots) bots[id].autoJoinEnabled = !!data.enabled;
    io.emit('botList', getBotList());
  });

  socket.on('bot:setPersistentCommand', data => {
    const bid = parseInt(data.id);
    if (!bid || !bots[bid]) return;
    bots[bid].persistentCommand = data.command || null;
    io.emit('botList', getBotList());
  });

  socket.on('bot:clearPersistentCommand', id => {
    const bid = parseInt(id);
    if (!bid || !bots[bid]) return;
    bots[bid].persistentCommand = null;
    io.emit('botList', getBotList());
  });

  socket.on('groups:create', data => { const name = (data.name || '').trim(); if (!name) return; const id = getNextGroupId(); botGroups.push({ id, name, botIds: [], leaderKey: data.leaderKey || '' }); updateBotNames(); io.emit('botGroups', botGroups); });
  socket.on('groups:remove', gid => { botGroups = botGroups.filter(g => g.id !== gid); for (const key in leaderConfigs) { const cfg = leaderConfigs[key]; if (cfg.assignedGroups) cfg.assignedGroups = cfg.assignedGroups.filter(x => x !== gid); } updateBotNames(); io.emit('botGroups', botGroups); io.emit('leaderConfigs', leaderConfigs); });
  socket.on('groups:update', data => { const g = botGroups.find(x => x.id === data.id); if (!g) return; if (data.name !== undefined) g.name = data.name.trim(); if (data.botIds !== undefined) g.botIds = data.botIds.filter(bid => !!bots[bid]); if (data.leaderKey !== undefined) g.leaderKey = data.leaderKey; updateBotNames(); io.emit('botGroups', botGroups); });
  socket.on('groups:sync', data => {
    if (!data) return;
    for (const gk in data) { const g = data[gk]; if (!g.id || !g.name) continue; const existing = botGroups.find(x => x.id === g.id); if (existing) { existing.name = g.name; existing.bots = g.bots || []; existing.leader = g.leader || ''; } else botGroups.push({ id: g.id, name: g.name, botIds: g.bots || [], leaderKey: g.leader || '' }); }
    for (const id in bots) bots[id].groups = data;
    io.emit('botGroups', botGroups);
  });

  socket.on('bot:chat', data => { if (data.id) { const b = bots[parseInt(data.id)]; if (b) b.sendChat(data.msg); } else forEachBot(b => b.sendChat(data.msg)); });
  socket.on('bot:leaderCommand', data => { const cmd = data.command; if (!cmd) return; const tm = cmd.match(/#(\d+)\s*$/); if (tm) { const b = bots[parseInt(tm[1])]; if (b) b.handleCommand('DashboardLeader', cmd); } else forEachBot(b => b.handleCommand('DashboardLeader', cmd)); });

  socket.on('bot:selectSlot', d => { const b = bots[parseInt(d.id)]; if (b) b.selectSlot(d.slot); });
  socket.on('bot:equipItem', d => { const b = bots[parseInt(d.id)]; if (b) b.equipItem(d.slot, d.destination); });
  socket.on('bot:dropItem', d => { const b = bots[parseInt(d.id)]; if (b) b.dropItem(d.slot); });
  socket.on('bot:moveItem', d => { const b = bots[parseInt(d.id)]; if (b) b.moveItem(d.from, d.to); });
  socket.on('bot:requestInventory', id => { const b = bots[parseInt(id)]; if (b && b.isConnected()) socket.emit('botInventory', { id: parseInt(id), inventory: b.getInventory() }); });
  socket.on('bot:requestStats', id => { const b = bots[parseInt(id)]; if (b && b.isConnected()) socket.emit('botStats', { id: parseInt(id), stats: { health: b.getHealth(), food: b.getFood(), position: b.getPosition() } }); });

  socket.on('webhook:toggle', data => { webhookState.enabled = !!data.enabled; if (data.url !== undefined) webhookState.url = data.url; io.emit('webhookState', webhookState); });
  socket.on('webhook:getState', () => socket.emit('webhookState', webhookState));

  socket.on('auto:setSteps', data => { const b = bots[parseInt(data.id)]; if (!b) return; b.autoSteps = data.steps || []; io.emit('autoConfig', getAutoConfig()); });
  socket.on('auto:start', id => { const b = bots[parseInt(id)]; if (b) b.startAuto(); });
  socket.on('auto:stop', id => { const b = bots[parseInt(id)]; if (b) b.stopAuto(); });
  socket.on('auto:startAll', () => { for (const id in bots) { const b = bots[id]; if (b.isConnected() && b.autoSteps.length > 0 && !b.isAssignedToAnyLeader()) b.startAuto(); } });
  socket.on('auto:getConfig', () => socket.emit('autoConfig', getAutoConfig()));

  socket.on('spam:start', d => { const b = bots[parseInt(d.id)]; if (b && b.isConnected()) b.startSpam(d.texts, d.cooldown); });
  socket.on('spam:stop', id => { const b = bots[parseInt(id)]; if (b) b.stopSpam(); });
  socket.on('spam:startAll', d => { for (const id in bots) { const b = bots[id]; if (b.isConnected()) b.startSpam(d.texts, d.cooldown); } });
  socket.on('spam:stopAll', () => { for (const id in bots) bots[id].stopSpam(); });
  socket.on('spam:updateTexts', texts => { for (const id in bots) bots[id].updateSpamTexts(texts); });
  socket.on('spam:updateCooldown', cd => { for (const id in bots) bots[id].updateSpamCooldown(cd); });

  socket.on('chatAutomations:set', data => {
    if (!Array.isArray(data)) return;
    chatAutomations = data.filter(r => r.trigger && r.response).map(r => ({
      trigger: String(r.trigger).trim(),
      response: String(r.response).trim(),
      matchType: r.matchType || 'contains',
      delay: Math.max(0, parseInt(r.delay) || 600)
    }));
    syncAutomationsToBots();
    io.emit('chatAutomations', chatAutomations);
  });
  socket.on('chatAutomations:get', () => socket.emit('chatAutomations', chatAutomations));

  socket.on('blacklist:add', name => {
    if (!name) return;
    blacklistedPlayers.add(name.toLowerCase().trim());
    syncBlacklistToBots();
    io.emit('blacklist', Array.from(blacklistedPlayers));
  });
  socket.on('blacklist:remove', name => {
    if (!name) return;
    blacklistedPlayers.delete(name.toLowerCase().trim());
    syncBlacklistToBots();
    io.emit('blacklist', Array.from(blacklistedPlayers));
  });
  socket.on('blacklist:set', data => {
    if (!Array.isArray(data)) return;
    blacklistedPlayers = new Set(data.map(n => n.toLowerCase().trim()).filter(Boolean));
    syncBlacklistToBots();
    io.emit('blacklist', Array.from(blacklistedPlayers));
  });
  socket.on('blacklist:get', () => socket.emit('blacklist', Array.from(blacklistedPlayers)));

  socket.on('blockedMessages:set', data => {
    if (!Array.isArray(data)) return;
    blockedMessages = data.filter(r => r.text).map(r => ({
      text: String(r.text).trim(),
      type: r.type === 'exact' ? 'exact' : 'contains'
    }));
    syncBlockedMessagesToBots();
    io.emit('blockedMessages', blockedMessages);
  });
  socket.on('blockedMessages:get', () => socket.emit('blockedMessages', blockedMessages));

  socket.on('ai:config', data => {
    const prevBotId = aiConfig.botId, prevEnabled = aiConfig.enabled;
    if (data.enabled !== undefined) aiConfig.enabled = !!data.enabled;
    if (data.botId !== undefined) aiConfig.botId = data.botId === '' || data.botId === null ? null : parseInt(data.botId);
    if (data.prompt !== undefined) aiConfig.prompt = String(data.prompt).slice(0, 50000);
    if (data.rules !== undefined) aiConfig.rules = String(data.rules).slice(0, 50000);
    if (data.info !== undefined) aiConfig.info = String(data.info).slice(0, 50000);
    if (data.accessMode !== undefined) aiConfig.accessMode = data.accessMode === 'private' ? 'private' : 'public';
    if (data.delay !== undefined) aiConfig.delay = clamp(parseInt(data.delay) || 300, 100, 10000);
    if (data.maxLen !== undefined) aiConfig.maxLen = clamp(parseInt(data.maxLen) || 90, 20, 200);
    if (data.cooldown !== undefined) aiConfig.cooldown = clamp(parseInt(data.cooldown) || 2500, 500, 30000);
    if (data.memory !== undefined) aiConfig.memory = clamp(parseInt(data.memory) || 10, 0, 50);
    if (!aiConfig.enabled || prevBotId !== aiConfig.botId || prevEnabled !== aiConfig.enabled) resetAIState();
    syncAIToBots(); io.emit('ai:state', aiConfig);
  });
  socket.on('ai:getState', () => socket.emit('ai:state', aiConfig));
  socket.on('ai:clearMemory', () => { if (aiConfig.botId) memory.clearConversations(aiConfig.botId, null); io.emit('ai:log', { sender: 'SYSTEM', message: 'Conversation memory cleared', type: 'ai' }); });
  socket.on('ai:clearAllMemory', () => { if (aiConfig.botId) { memory.clearMemories(aiConfig.botId); memory.clearConversations(aiConfig.botId, null); } io.emit('ai:log', { sender: 'SYSTEM', message: 'All memory cleared', type: 'ai' }); });
  socket.on('ai:stopTask', () => { aiActionAbortFlag = true; if (aiConfig.botId && bots[aiConfig.botId]) bots[aiConfig.botId].stopAITask(); aiActionRunning = false; });
  socket.on('ai:getMemoryStats', () => { if (aiConfig.botId) { const stats = memory.getStats(aiConfig.botId); socket.emit('ai:memoryStats', stats); } });
  socket.on('ai:getMemories', () => { if (aiConfig.botId) { const mems = memory.getAllMemories(aiConfig.botId, 50); const profiles = memory.getProfiles(aiConfig.botId, 20); socket.emit('ai:memories', { memories: mems, profiles }); } });
  socket.on('ai:forgetMemory', data => { if (aiConfig.botId && data.key) { memory.deleteMemory(aiConfig.botId, data.key, data.player || ''); const mems = memory.getAllMemories(aiConfig.botId, 50); const profiles = memory.getProfiles(aiConfig.botId, 20); socket.emit('ai:memories', { memories: mems, profiles }); } });
  socket.on('ai:getModelStatus', () => emitModelStatus());

  socket.on('disconnect', () => {});
});

process.on('uncaughtException', e => { const m = e.message || ''; if (m.indexOf('call stack') === -1) console.error('Uncaught:', m); });
process.on('unhandledRejection', e => console.error('Unhandled:', e && e.message ? e.message : e));
process.on('SIGINT', () => { memory.close(); process.exit(0); });
process.on('SIGTERM', () => { memory.close(); process.exit(0); });

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log('\n  ShadowBot v3 - http://0.0.0.0:' + PORT + '\n  Memory: ' + (memory.ready ? 'SQLite OK' : 'In-Memory') + '\n  AI Models: ' + AI_MODELS.length + ' configured\n'));

