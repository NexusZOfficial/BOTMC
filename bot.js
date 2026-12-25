
'use strict';

const mineflayer = require('mineflayer');
const Vec3 = require('vec3');
const https = require('https');

const SPAM_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const ANNOY_PREFIXES = ['Crazy,', 'LMAO', 'HAHAHA', '', 'LOL', 'Bruh', 'XDDD'];
const FOOD_NAMES = new Set([
  'apple','baked_potato','bread','carrot','cooked_beef','cooked_chicken',
  'cooked_porkchop','cooked_salmon','golden_apple','golden_carrot','steak',
  'porkchop','rotten_flesh','sweet_berries','dried_kelp','glow_berries'
]);

// Non-hostile / passive mobs we should NOT attack in mob farm
const PASSIVE_NAMES = new Set([
  'bat','cat','chicken','cod','cow','donkey','fox','frog','glow_squid',
  'horse','mooshroom','mule','ocelot','parrot','pig','pufferfish','rabbit',
  'salmon','sheep','skeleton_horse','snow_golem','squid','strider',
  'tropical_fish','turtle','villager','wandering_trader','axolotl',
  'allay','sniffer','tadpole','camel','armadillo'
]);

// Known hostile / farmable mob names (lowercase, snake_case as mineflayer reports)
const HOSTILE_NAMES = new Set([
  'zombie','skeleton','spider','creeper','enderman','witch','blaze','ghast',
  'happy_ghast','slime','magma_cube','phantom','drowned','husk','stray',
  'wither_skeleton','piglin','hoglin','zoglin','piglin_brute','vindicator',
  'evoker','pillager','ravager','vex','guardian','elder_guardian','shulker',
  'warden','cave_spider','silverfish','endermite','iron_golem','wolf',
  'bee','goat','creaking','bogged','breeze','elder_guardian'
]);

const CHAT_PATTERNS = [
  /^<(\w{3,16})>\s*(.*)$/,
  /^(\w{3,16}):\s*(.*)$/,
  /^(\w{3,16})\s*[»>]\s*(.*)$/,
  /^\[.*?\]\s*(\w{3,16})[:\s]\s*(.*)$/,
  /^\[.*?\]\s*<(\w{3,16})>\s*(.*)$/
];

const ARMY_DEFAULTS = {
  circleRadius:4, lineSpacing:1.5, shoulderPerRow:5, shoulderRowGap:2,
  shieldPerRow:6, shieldRowGap:1.5, wingSpacing:2, aggroRadius:6,
  guardRadius:10, takeoverRadius:20, formationAttack:true
};

const WEAPON_TIERS = { netherite:5, diamond:4, iron:3, golden:2, stone:2, chainmail:2, wooden:1, leather:1 };
const _tv = new Vec3(0, 0, 0);

class BotManager {
  constructor(io, id, settings, dedupFn) {
    this.io = io;
    this.id = id;
    this.settings = settings || {};
    this.isDuplicateChat = dedupFn || (() => false);

    this.bot = null;
    this.botUsername = '';
    this.leaders = [];
    this.leaderConfigs = {};
    this.allBotNames = null;
    this.totalBotCount = 1;
    this.mcData = null;

    this.followingPlayer = null;
    this._gotoTarget = null;
    this.isMoving = false;
    this.isMining = false;

    this.farming = false;
    this.farmBlockName = null;
    this.farmStats = { mined: 0 };
    this.mobFarming = false;
    this.mobFarmMode = 'move';

    this.guarding = false;
    this.guardRadius = 10;
    this.chaseTarget = null;
    this.lastAttackTime = 0;
    this.attackCooldown = 500;

    this.pvpActive = false;
    this.pvpTarget = null;
    this._pvpAbort = false;

    this.takeover = false;
    this.takeoverCenter = null;
    this.takeoverRadius = 20;

    this.formation = null;
    this.formationLeader = null;

    this.roaming = false;
    this.roamCenter = null;
    this.roamRadius = 20;

    this.annoyTargets = null;
    this.annoyAll = false;

    this.spamming = false;
    this.spamTexts = [];
    this.spamCooldown = 1500;
    this.spamIndex = 0;
    this._spamTimer = null;

    this.autoRunning = false;
    this.autoSteps = [];
    this.autoStepIndex = 0;

    this.aiEnabled = false;
    this.aiHandler = null;
    this.aiTaskRunning = false;
    this.aiTaskAbort = false;

    this.alias = '';
    this.groups = null;
    this.armySettings = Object.assign({}, ARMY_DEFAULTS);
    this.webhookActive = false;
    this.webhookUrl = '';
    this._whLast = 0;
    this.lastStats = '';
    this.lastPlayers = '';
    this.lastInventory = '';
    this.lastHost = '';
    this.lastPort = 25565;
    this.lastVersion = '1.21.11';
    this._intervals = {};

    this.persistentCommand = null;
    this.autoJoinEnabled = false;

    this.chatAutomations = [];
    this.blacklistedPlayers = new Set();
    this.blockedMessages = [];

    this._reconnectTimer = null;
  }

  _si(k, fn, ms) { this._ci(k); this._intervals[k] = setInterval(fn, ms); }
  _ci(k) { if (this._intervals[k]) { clearInterval(this._intervals[k]); this._intervals[k] = null; } }
  _ca() { for (const k in this._intervals) { if (this._intervals[k]) { clearInterval(this._intervals[k]); this._intervals[k] = null; } } }

  isConnected() { return !!(this.bot && this.bot.entity); }
  getHealth() { return this.bot ? this.bot.health || 0 : 0; }
  getFood() { return this.bot ? this.bot.food || 0 : 0; }
  getPosition() {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position) return { x:0, y:0, z:0 };
    const p = this.bot.entity.position;
    return { x: p.x|0, y: p.y|0, z: p.z|0 };
  }
  getEyePosition() {
    if (!this.bot || !this.bot.entity || !this.bot.entity.position) return null;
    return this.bot.entity.position.offset(0, 1.62, 0);
  }
  dist3d(a, b) { const dx=a.x-b.x, dy=a.y-b.y, dz=a.z-b.z; return Math.sqrt(dx*dx+dy*dy+dz*dz); }
  dSq(a, b) { if (!a || !b) return Infinity; const dx=a.x-b.x, dy=a.y-b.y, dz=a.z-b.z; return dx*dx+dy*dy+dz*dz; }
  toVec3(o) { if (!o) return null; if (o instanceof Vec3) return o; return new Vec3(o.x, o.y, o.z); }
  sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // ── Entity classification (robust for 1.21.11) ───────────────────────────

  _entityName(e) {
    if (!e) return '';
    // mineflayer may expose name as e.name, e.entityType.name, or e.mobType
    const raw = e.name || (e.entityType && e.entityType.name) || e.mobType || '';
    return raw.toLowerCase().replace(/ /g, '_');
  }

  _isLivingNonPlayer(e) {
    if (!e || !this.bot || !this.bot.entity) return false;
    if (e === this.bot.entity) return false;
    if (e.type === 'player') return false;
    // In 1.21.x mineflayer tags living entities as 'living', 'mob', 'hostile'
    // Also accept unknown types that have health > 0 (mobs always have health)
    const t = e.type;
    if (t === 'mob' || t === 'hostile' || t === 'living') return true;
    // Fallback: if entity has a valid HP field it's likely living
    if (typeof e.health === 'number' && e.health > 0) return true;
    return false;
  }

  isMobEntity(e) {
    if (!this._isLivingNonPlayer(e)) return false;
    const name = this._entityName(e);
    // If name is in passive list — skip
    if (name && PASSIVE_NAMES.has(name)) return false;
    // If name is in hostile list — yes
    if (name && HOSTILE_NAMES.has(name)) return true;
    // If name unknown but entity is living non-player — farm it anyway
    // (covers any new 1.21.11 mobs not yet in our list)
    if (!name) return true;
    // Unknown name: include if not passive
    return !PASSIVE_NAMES.has(name);
  }

  isHostileEntity(e) {
    if (!e || !this.bot || !this.bot.entity) return false;
    if (e === this.bot.entity) return false;
    if (e.type === 'player') {
      const u = e.username;
      return !(this._ilc(u) || this.isBotName(u) || u === this.botUsername);
    }
    return this._isLivingNonPlayer(e) && !PASSIVE_NAMES.has(this._entityName(e));
  }

  findNearestMob(center, radius) {
    if (!this.bot) return null;
    const rSq = radius * radius;
    let closest = null, closestDist = Infinity;
    for (const id in this.bot.entities) {
      const e = this.bot.entities[id];
      if (!this.isMobEntity(e)) continue;
      if (!e.position) continue;
      const d = this.dSq(center, e.position);
      if (d <= rSq && d < closestDist) { closest = e; closestDist = d; }
    }
    return closest;
  }

  findNearestHostile(center, radius) {
    if (!this.bot) return null;
    const rSq = radius * radius;
    let closest = null, closestDist = Infinity;
    for (const id in this.bot.entities) {
      const e = this.bot.entities[id];
      if (!this.isHostileEntity(e)) continue;
      if (!e.position) continue;
      const d = this.dSq(center, e.position);
      if (d <= rSq && d < closestDist) { closest = e; closestDist = d; }
    }
    return closest;
  }

  // ─────────────────────────────────────────────────────────────────────────

  getPlayerList() {
    if (!this.bot || !this.bot.players) return [];
    const l = [];
    for (const n in this.bot.players) {
      if (n === this.botUsername || !this._vp(n)) continue;
      l.push({ name: n, ping: this.bot.players[n].ping || 0, isLeader: this._ilc(n), inRange: !!this.bot.players[n].entity });
    }
    return l;
  }
  _vp(n) { return n.length>=3 && n.length<=16 && !/^slot/i.test(n) && !/^\d+$/.test(n) && /^\w{3,16}$/.test(n); }
  isValidPlayer(n) { return n && this._vp(n); }

  isBlacklisted(name) {
    if (!name) return false;
    return this.blacklistedPlayers.has(name.toLowerCase());
  }

  isBlockedMessage(text) {
    if (!text || !this.blockedMessages.length) return false;
    const low = text.toLowerCase();
    for (const rule of this.blockedMessages) {
      if (!rule.text) continue;
      if (rule.type === 'exact' && low === rule.text.toLowerCase()) return true;
      if (rule.type !== 'exact' && low.includes(rule.text.toLowerCase())) return true;
    }
    return false;
  }

  getInventory() {
    if (!this.bot || !this.bot.inventory) return { slots:[], armor:[], offhand:null, selectedSlot:0 };
    const inv = this.bot.inventory, slots = new Array(46);
    for (let i = 0; i < 46; i++) {
      const it = inv.slots[i];
      slots[i] = it ? { slot:i, name:it.name, displayName:it.displayName||it.name, count:it.count } : { slot:i, empty:true };
    }
    const armor = [], as = [5,6,7,8], an = ['helmet','chestplate','leggings','boots'];
    for (let i = 0; i < 4; i++) {
      const it = inv.slots[as[i]];
      armor.push(it ? { slot:as[i], name:it.name, displayName:it.displayName||it.name, type:an[i] } : { slot:as[i], empty:true, type:an[i] });
    }
    const off = inv.slots[45];
    return {
      slots, armor,
      offhand: off ? { slot:45, name:off.name, displayName:off.displayName||off.name, count:off.count } : { slot:45, empty:true },
      selectedSlot: this.bot.quickBarSlot || 0
    };
  }

  getInventorySummary() {
    if (!this.bot || !this.bot.inventory) return 'Empty inventory';
    const items = this.bot.inventory.items();
    if (!items.length) return 'Empty inventory';
    const counts = {};
    for (const it of items) { const n = it.displayName || it.name; counts[n] = (counts[n]||0) + it.count; }
    const parts = [];
    for (const n in counts) parts.push(counts[n] + 'x ' + n);
    return parts.slice(0, 15).join(', ') + (parts.length > 15 ? '...(+' + (parts.length-15) + ' more)' : '');
  }

  findItemInInventory(pattern) {
    if (!this.bot || !this.bot.inventory) return null;
    const p = pattern.toLowerCase().replace(/ /g, '_');
    const items = this.bot.inventory.items();
    let found = items.find(it => it.name.toLowerCase() === p);
    if (found) return found;
    found = items.find(it => it.name.toLowerCase().includes(p));
    if (found) return found;
    for (let i = 5; i <= 8; i++) {
      const it = this.bot.inventory.slots[i];
      if (it && (it.name.toLowerCase() === p || it.name.toLowerCase().includes(p))) return it;
    }
    const off = this.bot.inventory.slots[45];
    if (off && (off.name.toLowerCase() === p || off.name.toLowerCase().includes(p))) return off;
    return null;
  }

  findAllItemsInInventory(pattern) {
    if (!this.bot || !this.bot.inventory) return [];
    const p = pattern.toLowerCase().replace(/ /g, '_');
    return this.bot.inventory.items().filter(it =>
      it.name.toLowerCase() === p || it.name.toLowerCase().includes(p)
    );
  }

  async equipItemByName(pattern, destination) {
    if (!this.isConnected()) return false;
    const item = this.findItemInInventory(pattern);
    if (!item) return false;
    try { await this.bot.equip(item, destination || 'hand'); this.lastInventory = ''; return true; } catch(e) { return false; }
  }

  hasInOffhand(pattern) {
    if (!this.bot || !this.bot.inventory) return false;
    const off = this.bot.inventory.slots[45];
    if (!off) return false;
    const p = pattern.toLowerCase().replace(/ /g, '_');
    return off.name.toLowerCase() === p || off.name.toLowerCase().includes(p);
  }

  getDetailedInventoryDescription() {
    if (!this.bot || !this.bot.inventory) return 'Empty inventory';
    const lines = [];
    const held = this.bot.heldItem;
    if (held) lines.push('Main hand: ' + (held.displayName || held.name) + ' x' + held.count);
    else lines.push('Main hand: empty');
    const off = this.bot.inventory.slots[45];
    if (off) lines.push('Offhand: ' + (off.displayName || off.name) + ' x' + off.count);
    else lines.push('Offhand: empty');
    const armorSlots = [5,6,7,8];
    const armorNames = ['Helmet','Chestplate','Leggings','Boots'];
    for (let i = 0; i < 4; i++) {
      const it = this.bot.inventory.slots[armorSlots[i]];
      if (it) lines.push(armorNames[i] + ': ' + (it.displayName || it.name));
      else lines.push(armorNames[i] + ': empty');
    }
    const items = this.bot.inventory.items();
    if (items.length) {
      const counts = {};
      for (const it of items) { const n = it.displayName || it.name; counts[n] = (counts[n]||0) + it.count; }
      const parts = [];
      for (const n in counts) parts.push(counts[n] + 'x ' + n);
      lines.push('Inventory: ' + parts.slice(0, 20).join(', '));
    } else lines.push('Inventory: empty');
    return lines.join('\n');
  }

  _getTier(name) {
    if (!name) return 0;
    const n = name.toLowerCase();
    for (const tier in WEAPON_TIERS) if (n.includes(tier)) return WEAPON_TIERS[tier];
    return 0;
  }

  detectWeapons() {
    if (!this.bot || !this.bot.inventory) return {};
    const items = this.bot.inventory.items();
    const result = { sword:null, swordSlot:-1, swordTier:0, shield:null, shieldSlot:-1, bow:null, bowSlot:-1, totem:null, totemSlot:-1 };
    for (const item of items) {
      const n = item.name.toLowerCase(), slot = item.slot;
      if (n.includes('sword') && !n.includes('stick')) { const tier = this._getTier(n); if (tier > result.swordTier) { result.sword = item; result.swordSlot = slot; result.swordTier = tier; } }
      if (n === 'shield') { result.shield = item; result.shieldSlot = slot; }
      if (n === 'bow') { result.bow = item; result.bowSlot = slot; }
      if (n === 'totem_of_undying') { result.totem = item; result.totemSlot = slot; }
    }
    return result;
  }

  async _equipToHand(item) {
    if (!item || !this.isConnected()) return false;
    try { await this.bot.equip(item, 'hand'); this.lastInventory = ''; return true; } catch(e) { return false; }
  }

  async _equipToOffhand(item) {
    if (!item || !this.isConnected()) return false;
    try { await this.bot.equip(item, 'off-hand'); this.lastInventory = ''; return true; } catch(e) { return false; }
  }

  getNearbyInfo() {
    if (!this.bot || !this.bot.entity) return '';
    const pos = this.bot.entity.position, parts = [], players = [];
    for (const n in this.bot.players) {
      if (n === this.botUsername || !this._vp(n)) continue;
      const p = this.bot.players[n];
      if (p.entity) { const d = this.dist3d(pos, p.entity.position)|0; if (d < 50) players.push(n + '(' + d + 'm)'); }
    }
    if (players.length) parts.push('Players nearby: ' + players.slice(0,8).join(', '));
    const mobs = {};
    for (const id in this.bot.entities) {
      const e = this.bot.entities[id];
      if (!e || e === this.bot.entity || e.type === 'player' || !e.position) continue;
      if (this.dSq(pos, e.position) < 900) {
        const nm = this._entityName(e) || 'unknown';
        mobs[nm] = (mobs[nm]||0) + 1;
      }
    }
    const mp = [];
    for (const m in mobs) mp.push(mobs[m] + 'x ' + m);
    if (mp.length) parts.push('Mobs nearby: ' + mp.slice(0,8).join(', '));
    try { const time = this.bot.time.timeOfDay; parts.push(time < 12000 ? 'Daytime' : 'Nighttime'); } catch(e) {}
    return parts.join('. ');
  }

  softStop() {
    this._gotoTarget = null;
    this.followingPlayer = null;
    this.farming = false; this.farmBlockName = null;
    this.mobFarming = false;
    this.guarding = false; this.chaseTarget = null;
    this.formation = null; this.formationLeader = null;
    this.roaming = false; this.roamCenter = null;
    this.takeover = false; this.takeoverCenter = null;
    this.isMoving = false; this.isMining = false;
    this.pvpActive = false; this.pvpTarget = null; this._pvpAbort = true;
    const ak = ['goto','follow','guard','chase','formation','formationCombat',
                 'roam','mobFarm','takeover','takeoverCombat','pvp'];
    for (let i = 0; i < ak.length; i++) this._ci(ak[i]);
    if (this.bot) {
      try { this.bot.clearControlStates(); } catch(e) {}
      try { this.bot.stopDigging(); } catch(e) {}
    }
  }

  stopAITask() { this.aiTaskAbort = true; this.aiTaskRunning = false; this.softStop(); }

  killSwitch() {
    this.annoyTargets = null; this.annoyAll = false;
    this._gotoTarget = null;
    this.autoRunning = false; this.autoStepIndex = 0;
    this.aiTaskAbort = true; this.aiTaskRunning = false;
    this.stopSpam();
    this.softStop();
  }

  resetState() {
    this.annoyTargets = null; this.annoyAll = false;
    this.farming = false; this.farmBlockName = null;
    this.farmStats = { mined: 0 };
    this.mobFarming = false; this.mobFarmMode = 'move';
    this.takeover = false; this.takeoverCenter = null;
    this.guarding = false; this.chaseTarget = null;
    this.followingPlayer = null;
    this.isMoving = false; this.isMining = false;
    this.formation = null; this.formationLeader = null;
    this.roaming = false; this.roamCenter = null;
    this.lastAttackTime = 0;
    this._gotoTarget = null;
    this.autoRunning = false; this.autoStepIndex = 0;
    this.aiTaskRunning = false; this.aiTaskAbort = false;
    this.pvpActive = false; this.pvpTarget = null; this._pvpAbort = false;
    this.stopSpam();
  }

  log(msg, type) {
    if (!type) type = 'info';
    const ts = new Date().toLocaleTimeString();
    console.log('[#' + this.id + '][' + ts + '] ' + msg);
    this.io.emit('log', { id: this.id, message: '[#' + this.id + '] ' + msg, type, timestamp: ts });
  }

  spamSuffix() {
    const len = this.settings.spamBypass || 0;
    if (len <= 0) return '';
    let s = ' ';
    for (let i = 0; i < len; i++) s += SPAM_CHARS[(Math.random() * 36)|0];
    return s;
  }

  cleanUsername(r) {
    if (!r) return null;
    const c = r.replace(/§[0-9a-fklmnor]/gi,'').replace(/[\[\]<>]/g,'').trim();
    const m = c.match(/(\w{3,16})/);
    return m ? m[1] : null;
  }

  _ilc(n) {
    const c = this.cleanUsername(n); if (!c) return false;
    const lo = c.toLowerCase();
    for (let i = 0; i < this.leaders.length; i++) {
      const lc = this.cleanUsername(this.leaders[i]);
      if (lc && lc.toLowerCase() === lo) return true;
    }
    return false;
  }

  isLeader(n) { return this._ilc(n); }

  isBotName(n) {
    if (!n) return false;
    if (n === this.botUsername) return true;
    return this.allBotNames ? this.allBotNames.has(n.toLowerCase()) : false;
  }

  getLeaderConfig(s) { const c = this.cleanUsername(s); return c ? this.leaderConfigs[c.toLowerCase()] : null; }

  shouldListenTo(s) {
    if (s === 'DashboardLeader') return true;
    if (this.isBlacklisted(s)) return false;
    const cfg = this.getLeaderConfig(s);
    if (!cfg) return false;
    if (!cfg.assignedBots || cfg.assignedBots.length === 0) return true;
    return cfg.assignedBots.indexOf(this.id) !== -1;
  }

  isAssignedToAnyLeader() {
    for (const k in this.leaderConfigs) {
      const lc = this.leaderConfigs[k];
      if (lc.assignedBots && lc.assignedBots.length > 0 && lc.assignedBots.indexOf(this.id) !== -1) return true;
    }
    return false;
  }

  findGroup(token) {
    if (!this.groups || !token) return null;
    const low = token.toLowerCase();
    for (const gk in this.groups) {
      const g = this.groups[gk];
      if (g.id === low || g.name.toLowerCase() === low) return g;
    }
    return null;
  }

  isGroupLeader(group, sender) {
    if (!group || !group.leader) return false;
    const cfg = this.leaderConfigs[group.leader];
    if (!cfg) return false;
    const sc = this.cleanUsername(sender);
    return sc && sc.toLowerCase() === cfg.name.toLowerCase();
  }

  isAttackReady() { return Date.now() - this.lastAttackTime >= this.attackCooldown; }

  smartAttack(e) {
    if (!e || !this.isAttackReady() || !this.bot || !this.bot.entity) return false;
    try {
      _tv.x = e.position.x;
      _tv.y = e.position.y + (e.height || 1) * 0.5;
      _tv.z = e.position.z;
      this.bot.lookAt(_tv, true);
      this.bot.attack(e);
      this.lastAttackTime = Date.now();
      return true;
    } catch(err) { return false; }
  }

  findEntityByName(name) {
    if (!this.bot) return null;
    const lo = name.toLowerCase();
    for (const id in this.bot.entities) {
      const e = this.bot.entities[id];
      if (!e) continue;
      if (e.type === 'player' && e.username && e.username.toLowerCase() === lo) return e;
      if (this._entityName(e) === lo) return e;
    }
    return null;
  }

  goto(loc, keep) {
    if (!this.bot || !this.bot.entity || !loc) return;
    this._gotoTarget = this.toVec3(loc);
    if (!this._gotoTarget) return;
    if (this._intervals.goto) return;

    let lastX = 0, lastZ = 0, stuckTicks = 0, unstucking = false;

    this._si('goto', () => {
      const bot = this.bot;
      if (!bot || !bot.entity || !bot.entity.position || !this._gotoTarget) { this.stopGoto(); return; }
      if (unstucking) return;

      const pos = bot.entity.position, t = this._gotoTarget;
      const dx = t.x - pos.x, dy = t.y - pos.y, dz = t.z - pos.z;
      const distSq = dx*dx + dy*dy + dz*dz;

      if (distSq < 4) {
        if (keep) { try { bot.clearControlStates(); } catch(e) {} }
        else this.stopGoto();
        return;
      }

      const moved = Math.abs(pos.x - lastX) + Math.abs(pos.z - lastZ);
      if (moved < 0.04 && lastX !== 0) stuckTicks++;
      else stuckTicks = 0;
      lastX = pos.x; lastZ = pos.z;

      if (stuckTicks >= 3) {
        stuckTicks = 0; unstucking = true;
        bot.clearControlStates();
        setTimeout(() => {
          if (!this.bot || !this.bot.entity || !this._gotoTarget) { unstucking = false; return; }
          bot.setControlState('jump', true);
          setTimeout(() => {
            if (!this.bot || !this.bot.entity || !this._gotoTarget) { unstucking = false; return; }
            try { bot.lookAt(this._gotoTarget, true); } catch(e) {}
            bot.setControlState('forward', true);
            bot.setControlState('sprint', true);
            setTimeout(() => {
              try { bot.setControlState('jump', false); } catch(e) {}
              unstucking = false; lastX = 0; lastZ = 0;
            }, 350);
          }, 100);
        }, 80);
        return;
      }

      try { bot.lookAt(t, true); } catch(e) { this.stopGoto(); return; }
      bot.setControlState('forward', true);
      bot.setControlState('sprint', true);

      if (bot.entity.onGround) {
        bot.setControlState('jump', true);
        setTimeout(() => { try { if (this.bot) this.bot.setControlState('jump', false); } catch(e) {} }, 100);
      }
    }, 100);
  }

  stopGoto() {
    this._gotoTarget = null;
    this._ci('goto');
    try { this.bot && this.bot.clearControlStates(); } catch(e) {}
  }

  async startPVP(targetName) {
    if (!this.isConnected()) return;
    this.softStop();
    await this.sleep(100);
    this.pvpActive = true; this._pvpAbort = false;
    this.pvpTarget = targetName; this.isMoving = true;
    const weapons = this.detectWeapons();
    if (weapons.sword) await this._equipToHand(weapons.sword);
    if (weapons.totem && !this.hasInOffhand('totem')) await this._equipToOffhand(weapons.totem);
    else if (weapons.shield && !this.hasInOffhand('shield')) await this._equipToOffhand(weapons.shield);
    this.log('PVP started vs ' + targetName);
    this.io.emit('pvpStatus', { id: this.id, active: true, target: targetName });
    let misses = 0;
    while (!this._pvpAbort && this.isConnected()) {
      const e = this._resolveTarget(targetName);
      if (!e) { await this.sleep(500); misses++; if (misses > 8) break; continue; }
      misses = 0;
      const dist = Math.sqrt(this.dSq(this.bot.entity.position, e.position));
      if (dist > 4) { this.goto(e.position, true); await this.sleep(100); continue; }
      this.stopGoto();
      try { this.bot.clearControlStates(); } catch(err) {}
      try { _tv.x=e.position.x; _tv.y=e.position.y+(e.height||1)*0.5; _tv.z=e.position.z; await this.bot.lookAt(_tv, true); } catch(err) {}
      this.bot.setControlState('sprint', true);
      if (this.bot.entity.onGround && this.isAttackReady()) {
        this.bot.setControlState('jump', true);
        await this.sleep(60);
        this.bot.setControlState('jump', false);
        await this.sleep(120);
      }
      if (this.isAttackReady()) {
        const t = this._resolveTarget(targetName);
        if (t) { try { this.bot.attack(t); this.lastAttackTime = Date.now(); } catch(err) {} }
      }
      this.bot.setControlState('sprint', false);
      await this.sleep(this.attackCooldown);
    }
    this.pvpActive = false; this.pvpTarget = null; this.isMoving = false;
    this.io.emit('pvpStatus', { id: this.id, active: false, target: null });
    this.log('PVP ended');
  }

  stopPVP() {
    this._pvpAbort = true; this.pvpActive = false; this.pvpTarget = null;
    this._ci('pvp'); this.stopGoto(); this.isMoving = false;
    this.io.emit('pvpStatus', { id: this.id, active: false, target: null });
  }

  _resolveTarget(name) {
    if (!this.bot) return null;
    const resolved = this._rp(name);
    if (resolved && this.bot.players[resolved] && this.bot.players[resolved].entity) return this.bot.players[resolved].entity;
    return this.findEntityByName(name);
  }

  startSpam(texts, cooldown) {
    if (!this.isConnected()) return;
    this.stopSpam();
    if (!texts || !texts.length) return;
    this.spamTexts = texts.slice();
    this.spamCooldown = Math.max(800, cooldown || 1500);
    this.spamming = true; this.spamIndex = 0;
    this.log('Spam started (' + this.spamTexts.length + ' texts, ' + this.spamCooldown + 'ms)');
    this.io.emit('spam:status', { id: this.id, active: true, texts: this.spamTexts, cooldown: this.spamCooldown });
    this._runSpamTick();
  }

  _runSpamTick() {
    if (!this.spamming || !this.isConnected()) { this.stopSpam(); return; }
    if (!this.spamTexts.length) { this.stopSpam(); return; }
    const text = this.spamTexts[this.spamIndex % this.spamTexts.length];
    this.spamIndex++;
    try { this.bot.chat(text + this.spamSuffix()); } catch(e) {}
    this._spamTimer = setTimeout(() => this._runSpamTick(), this.spamCooldown);
  }

  stopSpam() {
    this.spamming = false; this.spamIndex = 0;
    if (this._spamTimer) { clearTimeout(this._spamTimer); this._spamTimer = null; }
    this.io.emit('spam:status', { id: this.id, active: false, texts: this.spamTexts, cooldown: this.spamCooldown });
  }

  updateSpamTexts(texts) {
    this.spamTexts = texts && texts.length ? texts.slice() : [];
    if (this.spamming && !this.spamTexts.length) this.stopSpam();
    this.io.emit('spam:status', { id: this.id, active: this.spamming, texts: this.spamTexts, cooldown: this.spamCooldown });
  }

  updateSpamCooldown(cd) {
    this.spamCooldown = Math.max(800, cd || 1500);
    this.io.emit('spam:status', { id: this.id, active: this.spamming, texts: this.spamTexts, cooldown: this.spamCooldown });
  }

  runChatAutomations(text) {
    if (!this.isConnected() || !text || !this.chatAutomations.length) return;
    const low = text.toLowerCase();
    for (const rule of this.chatAutomations) {
      if (!rule.trigger || !rule.response) continue;
      const t = rule.trigger.toLowerCase();
      const match = rule.matchType === 'exact' ? low === t : rule.matchType === 'startswith' ? low.startsWith(t) : low.includes(t);
      if (match) {
        const delay = rule.delay || 600;
        setTimeout(() => {
          if (this.isConnected()) {
            const resp = rule.response;
            if (this.isBlockedMessage(resp)) return;
            this.bot.chat(resp);
            this.log('[AUTO] Sent: ' + resp);
          }
        }, delay);
      }
    }
  }

  _collectText(o) {
    if (!o) return '';
    if (typeof o === 'string') return o;
    let t = o.text || '';
    if (Array.isArray(o.extra)) for (let i = 0; i < o.extra.length; i++) t += this._collectText(o.extra[i]);
    if (Array.isArray(o.with)) for (let i = 0; i < o.with.length; i++) t += this._collectText(o.with[i]);
    return t;
  }

  _parseServerChat(json) {
    try {
      const raw = typeof json === 'string' ? JSON.parse(json) : json;
      if (!raw) return null;
      const outerExtra = raw.extra?.[0]?.extra;
      if (!Array.isArray(outerExtra) || outerExtra.length < 3) return null;
      const usernameNode = outerExtra[0]?.extra?.[0]?.extra?.[0]?.hoverEvent?.contents?.extra?.[0]?.extra?.[0]?.extra?.[0];
      const username = usernameNode?.text?.trim();
      if (!username) return null;
      const nameBlock = outerExtra[1]?.extra?.[0]?.extra?.[0]?.extra?.[0]?.extra?.[0];
      const rank = nameBlock?.text?.trim() || null;
      const chatRaw = this._collectText(outerExtra[2]).trim();
      const chatText = chatRaw.replace(/^:\s*/, '');
      if (!chatText) return null;
      return { rank, username, chatText };
    } catch(e) { return null; }
  }

  scheduleReconnect(delay) {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (!this.autoJoinEnabled) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this.autoJoinEnabled || this.isConnected()) return;
      this.log('Auto-rejoin: reconnecting...', 'warn');
      this.connect(this.botUsername, this.lastHost, this.lastPort, this.lastVersion);
    }, delay || 10000);
  }

  connect(username, host, port, version) {
    if (this.bot) this.disconnect();
    this.botUsername = username;
    this.lastHost = host; this.lastPort = port; this.lastVersion = version;
    this.resetState();
    this.log('Connecting...');
    try {
      this.bot = mineflayer.createBot({
        host, port: parseInt(port)||25565, username,
        version: version||'1.21.11', auth: 'offline',
        checkTimeoutInterval: 120000, keepAlive: true, hideErrors: true,
        viewDistance: this.settings.viewDistance||2,
        chatLengthLimit: 256, physicsEnabled: true
      });
      const bot = this.bot, cl = bot._client;
      bot.on('error', () => {});
      if (cl) {
        cl.on('error', () => {});
        if (cl.socket) {
          cl.socket.setNoDelay(true);
          cl.socket.setKeepAlive(true, 15000);
          cl.socket.setTimeout(120000);
          cl.socket.on('timeout', () => { try { cl.socket.destroy(); } catch(e) {} });
        }
      }
      bot.on('login', () => {
        this.log('Logged in');
        try {
          cl.write('settings', {
            locale:'en_US', viewDistance: this.settings.viewDistance||2,
            chatFlags:2, chatColors:false, skinParts:0,
            mainHand:1, enableTextFiltering:false, allowServerListings:false
          });
        } catch(e) {}
        this.io.emit('botStatus', { id: this.id, connected: true, botName: bot.username });
        this.io.emit('botList', null);
      });
      bot.on('spawn', () => {
        this.log('Spawned');
        // Try exact version first, then fall back for minecraft-data compatibility
        try { this.mcData = require('minecraft-data')(bot.version); } catch(e) {
          try { this.mcData = require('minecraft-data')('1.21.4'); } catch(e2) {
            try { this.mcData = require('minecraft-data')('1.21.1'); } catch(e3) {}
          }
        }
        setTimeout(() => { this.startUpdateLoop(); }, this.id * 150);
        if (this.persistentCommand) {
          setTimeout(() => {
            this.log('Resuming persistent command: ' + this.persistentCommand);
            this.handleCommand('DashboardLeader', '#' + this.persistentCommand);
          }, 3000);
        }
      });
      bot.on('health', () => this._emitStatsNow());
      bot.on('death', () => {
        this.killSwitch();
        setTimeout(() => { try { this.bot && this.bot.respawn(); } catch(e) {} }, 3000);
      });

      bot.on('message', (msg, pos) => {
        if (pos !== 'chat' && pos !== 'system') return;
        const plain = msg.toString().trim();
        if (!plain) return;
        const ts = new Date().toLocaleTimeString();
        const json = msg.json ?? (msg.unsigned?.json ?? null);
        const parsed = this._parseServerChat(json);

        if (parsed) {
          const { rank, username, chatText } = parsed;
          if (this.isBlacklisted(username)) return;
          const resolvedSender = this._rp(username) || username;
          if (!this.isDuplicateChat(plain)) {
            this.io.emit('chat', { id:this.id, raw:plain, sender:resolvedSender, content:chatText, rank:rank||null, type:'incoming', timestamp:ts });
          }
          if (this.webhookActive) this.sendWebhook((rank?'['+rank+'] ':'')+resolvedSender, chatText);
          this._handleAnnoy(resolvedSender, chatText);
          this.runChatAutomations(chatText);
          if (this._ilc(resolvedSender)) this._processLeaderChat(resolvedSender, chatText);
          this._handleAITrigger(resolvedSender, chatText);
          return;
        }

        if (plain.endsWith('joined the game') || plain.endsWith('left the game')) {
          this.io.emit('systemMsg', { id: this.id, raw: plain, timestamp: ts });
          return;
        }

        let sender = null, content = plain;
        const cl2 = plain.replace(/§[0-9a-fklmnor]/gi, '');
        for (let i = 0; i < CHAT_PATTERNS.length; i++) {
          const m = cl2.match(CHAT_PATTERNS[i]);
          if (m && m[1] && this.isValidPlayer(m[1])) {
            const f = this._rp(m[1]);
            if (f) { sender = f; content = m[2] || ''; break; }
          }
        }

        if (!sender && this.bot && this.bot.players) {
          const low = plain.replace(/§[0-9a-fklmnor]/gi, '').toLowerCase();
          for (const pn in this.bot.players) {
            if (pn === this.botUsername || !this._vp(pn)) continue;
            const pl = pn.toLowerCase();
            if (low.indexOf('<' + pl + '>') !== -1 || low.indexOf(pl + ':') !== -1) {
              sender = pn;
              const i = low.indexOf(pl);
              if (i !== -1) content = plain.substring(i + pn.length).replace(/^[\s:»>]+/, '') || plain;
              break;
            }
          }
        }

        if (!sender) {
          this.io.emit('systemMsg', { id: this.id, raw: plain, timestamp: ts });
          if (!this.isDuplicateChat(plain)) {
            this.io.emit('chat', { id:this.id, raw:plain, sender:null, content:plain, type:'incoming', timestamp:ts });
          }
          this.runChatAutomations(plain);
        } else {
          if (this.isBlacklisted(sender)) return;
          if (!this.isDuplicateChat(plain)) {
            this.io.emit('chat', { id:this.id, raw:plain, sender, content, type:'incoming', timestamp:ts });
          }
          if (this.webhookActive) this.sendWebhook(sender, content);
          this._handleAnnoy(sender, content);
          this.runChatAutomations(content);
          if (this._ilc(sender)) this._processLeaderChat(sender, content);
          this._handleAITrigger(sender, content);
        }
      });

      bot.on('playerLeft', p => {
        if (p && this.followingPlayer === p.username) this.stopFollowing();
        if (p && this.chaseTarget === p.username) this.stopChase();
        if (p && this.pvpTarget === p.username) this.stopPVP();
      });

      const onDisconnect = (reason, type) => {
        this.log((type||'DC') + ': ' + (reason||'unknown'), 'warn');
        this.cleanup();
        if (this.autoJoinEnabled) this.scheduleReconnect(10000);
      };

      bot.on('kicked', r => {
        let reason = 'Unknown';
        try { reason = typeof r === 'string' ? r : JSON.stringify(r).substring(0, 60); } catch(e) {}
        onDisconnect(reason, 'Kicked');
      });
      bot.on('end', r => {
        if (r !== 'disconnect.quitting') onDisconnect(r || 'connection closed', 'End');
        else this.cleanup();
      });
    } catch(err) {
      this.log('Failed: ' + err.message, 'error');
      this.io.emit('botStatus', { id: this.id, connected: false });
    }
  }

  disconnect() {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    const wasAutoJoin = this.autoJoinEnabled;
    this.autoJoinEnabled = false;
    this.killSwitch(); this._ca(); this.resetState();
    if (this.bot) {
      try { this.bot.removeAllListeners(); } catch(e) {}
      try { this.bot._client && this.bot._client.removeAllListeners(); } catch(e) {}
      try { this.bot.end('disconnect.quitting'); } catch(e) {}
      this.bot = null; this.mcData = null;
    }
    this.autoJoinEnabled = wasAutoJoin;
    this.io.emit('botStatus', { id: this.id, connected: false });
  }

  cleanup() {
    this.killSwitch(); this._ca(); this.resetState();
    if (this.bot) {
      try { this.bot.removeAllListeners(); } catch(e) {}
      try { this.bot._client && this.bot._client.removeAllListeners(); } catch(e) {}
    }
    this.bot = null; this.mcData = null;
    this.io.emit('botStatus', { id: this.id, connected: false });
  }

  startUpdateLoop() {
    this._ci('update');
    let t = 0;
    const o = this.id % 10;
    this._si('update', () => {
      if (!this.isConnected()) return;
      t++;
      if (t % 10 === o) this._emitStatsCached();
      if (t % 25 === (o+5)%25) this._emitPlayersCached();
      if (t % 20 === (o+3)%20) this._emitInventoryCached();
      if (t > 10000) t = 0;
    }, 1000);
  }

  _emitStatsCached() {
    const h = this.getHealth(), f = this.getFood(), p = this.getPosition();
    const k = (h|0)+'|'+(f|0)+'|'+p.x+'|'+p.y+'|'+p.z;
    if (k !== this.lastStats) { this.lastStats = k; this.io.emit('botStats', { id:this.id, stats:{ health:h, food:f, position:p } }); }
  }
  _emitStatsNow() { this.lastStats = ''; this._emitStatsCached(); }
  _emitPlayersCached() {
    const p = this.getPlayerList();
    const k = p.length === 0 ? '' : p.map(x => x.name+(x.inRange?'1':'0')).join(',');
    if (k !== this.lastPlayers) { this.lastPlayers = k; this.io.emit('botPlayers', { id:this.id, players:p }); }
  }
  _emitInventoryCached() {
    const inv = this.getInventory();
    let k = '';
    for (let i = 0; i < inv.slots.length; i++) {
      if (!inv.slots[i].empty) k += inv.slots[i].slot+':'+inv.slots[i].name+':'+inv.slots[i].count+',';
    }
    k += '|' + inv.selectedSlot;
    if (k !== this.lastInventory) { this.lastInventory = k; this.io.emit('botInventory', { id:this.id, inventory:inv }); }
  }

  sendWebhook(sender, content) {
    if (!this.webhookActive || !this.webhookUrl || !content) return;
    const now = Date.now(), delay = Math.max(0, 800-(now-this._whLast));
    setTimeout(() => {
      this._whLast = Date.now();
      try {
        const body = JSON.stringify({ username:(sender||'Server').substring(0,80), content:content.substring(0,2000) });
        const u = new URL(this.webhookUrl);
        const req = https.request({
          hostname:u.hostname, port:443, path:u.pathname,
          method:'POST', headers:{ 'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(body) }, timeout:5000
        }, res => {
          res.on('data', ()=>{}); res.on('end', ()=>{});
          if (res.statusCode === 429) { const ra = parseInt(res.headers['retry-after'])||2; setTimeout(() => this.sendWebhook(sender, content), ra*1000); }
        });
        req.on('error', ()=>{}); req.on('timeout', ()=>{ try { req.destroy(); } catch(e) {} });
        req.write(body); req.end();
      } catch(e) {}
    }, delay);
  }

  _handleAnnoy(sender, content) {
    if (!sender || sender === this.botUsername || this._ilc(sender) || this.isBotName(sender)) return;
    if (this.isBlacklisted(sender)) return;
    if (this.annoyAll || (this.annoyTargets && this.annoyTargets.has(sender.toLowerCase()))) {
      const pfx = ANNOY_PREFIXES[(Math.random()*ANNOY_PREFIXES.length)|0];
      const reply = pfx ? pfx + ' ' + sender + ' said "' + content + '"' : '"' + content + '"';
      setTimeout(() => this.sendChat(reply), 500 + Math.random()*1500);
    }
  }

  _handleAITrigger(sender, content) {
    if (!sender || sender === this.botUsername || this.isBotName(sender)) return;
    if (this.isBlacklisted(sender)) return;
    if (!this.aiEnabled || !this.aiHandler) return;
    const trimmed = (content || '').trim();
    if (trimmed.charAt(0) === '%') {
      const question = trimmed.substring(1).trim();
      if (question.length > 0) { try { this.aiHandler(this.id, sender, question); } catch(e) {} }
    }
  }

  _processLeaderChat(sender, content) {
    if (this.isBlacklisted(sender)) return;
    const cfg = this.getLeaderConfig(sender);
    if (!cfg) return;
    const prefix = cfg.prefix || '#', dp = prefix + prefix;
    if (content.indexOf(dp) === 0) {
      const afterDp = content.slice(dp.length).trim();
      const gr = this._extractGroupTarget(afterDp, sender);
      if (gr) { if (gr.shouldExecute) this.handleCommand(sender, '#' + gr.command); return; }
      const ar = this._extractAliasTarget(afterDp);
      if (ar) { if (ar.shouldExecute) this.handleCommand(sender, '#' + ar.command); return; }
      if (this.shouldListenTo(sender) && this.isAssignedToAnyLeader()) this.handleCommand(sender, '#' + afterDp);
    } else if (content.indexOf(prefix) === 0) {
      const afterP = content.slice(prefix.length).trim();
      const gr = this._extractGroupTarget(afterP, sender);
      if (gr) { if (gr.shouldExecute) this.handleCommand(sender, '#' + gr.command); return; }
      const ar = this._extractAliasTarget(afterP);
      if (ar) { if (ar.shouldExecute) this.handleCommand(sender, '#' + ar.command); return; }
      if (!this.isAssignedToAnyLeader()) this.handleCommand(sender, '#' + afterP);
    }
  }

  _extractAliasTarget(text) {
    if (!this.alias || !text) return null;
    const alias = this.alias.toLowerCase(), hashAlias = '#' + alias;
    const words = text.split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      const w = words[i].toLowerCase();
      if (w === alias || w === hashAlias) {
        const remaining = words.filter((_,idx) => idx !== i).join(' ').trim();
        if (!remaining) return null;
        return { shouldExecute: true, command: remaining };
      }
    }
    return null;
  }

  _extractGroupTarget(text, sender) {
    if (!this.groups || !text) return null;
    const words = text.split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      const w = words[i].toLowerCase().replace(/^#/, '');
      if (!w) continue;
      const group = this.findGroup(w);
      if (group) {
        if (!this.isGroupLeader(group, sender)) return { shouldExecute: false };
        if (!group.bots || group.bots.indexOf(this.id) === -1) return { shouldExecute: false };
        const remaining = words.filter((_,idx) => idx !== i).join(' ').trim();
        if (!remaining) return null;
        return { shouldExecute: true, command: remaining };
      }
    }
    return null;
  }

  _rp(name) {
    if (!this.bot || !this.bot.players) return null;
    if (this.bot.players[name]) return name;
    const lo = name.toLowerCase();
    for (const p in this.bot.players) if (p.toLowerCase() === lo) return p;
    return null;
  }

  sendChat(msg) {
    if (!this.isConnected()) return;
    if (this.isBlockedMessage(msg)) return;
    try { this.bot.chat(msg + this.spamSuffix()); } catch(e) {}
  }

  attack() {
    if (!this.isConnected()) return;
    const e = this.bot.nearestEntity(en => this.isHostileEntity(en));
    if (e) this.smartAttack(e);
    else try { this.bot.swingArm(); } catch(e) {}
  }

  async useItem() {
    if (!this.isConnected()) return;
    try { this.bot.activateItem(); await this.sleep(50); try { this.bot.deactivateItem(); } catch(e) {} } catch(e) {}
  }

  async eat() {
    if (!this.isConnected()) return;
    try {
      const items = this.bot.inventory.items();
      let food = null;
      for (let i = 0; i < items.length; i++) if (FOOD_NAMES.has(items[i].name)) { food = items[i]; break; }
      if (!food) return;
      await this.bot.equip(food, 'hand');
      this.bot.activateItem();
      await this.sleep(1700);
      try { this.bot.deactivateItem(); } catch(e) {}
    } catch(e) {}
  }

  look(dir) {
    if (!this.isConnected()) return;
    const y = this.bot.entity.yaw, p = this.bot.entity.pitch, t = 0.7854;
    let ny = y, np = p;
    if (dir === 'left') ny = y+t;
    else if (dir === 'right') ny = y-t;
    else if (dir === 'up') np = Math.max(p-t,-1.5708);
    else if (dir === 'down') np = Math.min(p+t,1.5708);
    this.bot.look(ny, np, true);
  }

  jump() {
    if (!this.isConnected()) return;
    this.bot.setControlState('jump', true);
    setTimeout(() => { try { this.bot && this.bot.setControlState('jump', false); } catch(e) {} }, 100);
  }

  stopFollowing() { this._ci('follow'); this.stopGoto(); this.followingPlayer = null; this.isMoving = false; }

  cmdFollow(sender, args) {
    if (!this.isConnected()) return;
    this.softStop();
    let t = (args && args[0]) || this.cleanUsername(sender) || sender;
    const resolved = this._rp(t);
    if (!resolved) return;
    t = resolved;
    const p = this.bot.players[t];
    if (!p || !p.entity) return;
    this.followingPlayer = t; this.isMoving = true;
    this._si('follow', () => {
      if (!this.bot) { this.stopFollowing(); return; }
      const p = this.bot.players[this.followingPlayer];
      if (!p || !p.entity) { this.stopFollowing(); return; }
      this.goto(p.entity.position, true);
    }, 300);
  }

  startGuard(ln, r) {
    if (!this.isConnected()) return;
    this.guarding = true;
    this.guardRadius = r || this.armySettings.guardRadius;
    this._si('guard', () => {
      if (!this.isConnected() || !this.guarding) { this.stopGuard(); return; }
      let center = this.bot.entity.position;
      if (ln && ln !== 'DashboardLeader') {
        const lp = this.bot.players[ln];
        if (lp && lp.entity) center = lp.entity.position;
      } else if (this.settings.guardCenter === 'leader' && this.leaders[0]) {
        const lp = this.bot.players[this.leaders[0]];
        if (lp && lp.entity) center = lp.entity.position;
      }
      const cl = this.findNearestHostile(center, this.guardRadius);
      if (cl) {
        const d = this.dSq(this.bot.entity.position, cl.position);
        if (d <= 12.25) { this.stopGoto(); try { this.bot.clearControlStates(); } catch(e) {} this.smartAttack(cl); }
        else this.goto(cl.position, true);
      }
    }, 350);
  }

  stopGuard() { this.guarding = false; this._ci('guard'); this.stopGoto(); }

  startChase(name) {
    if (!this.isConnected()) return;
    let t = name, p = this.bot.players[t];
    if (!p || !p.entity) { t = this._rp(name); if (t) p = this.bot.players[t]; }
    if (!p || !p.entity) return;
    this.chaseTarget = t; this.isMoving = true;
    this._si('chase', () => {
      if (!this.isConnected() || !this.chaseTarget) { this.stopChase(); return; }
      const p = this.bot.players[this.chaseTarget];
      if (!p || !p.entity) { this.stopChase(); return; }
      const d = this.dSq(this.bot.entity.position, p.entity.position);
      if (d <= 12.25) { this.stopGoto(); try { this.bot.clearControlStates(); } catch(e) {} this.smartAttack(p.entity); }
      else this.goto(p.entity.position, true);
    }, 250);
  }

  stopChase() { this._ci('chase'); this.stopGoto(); this.chaseTarget = null; this.isMoving = false; }

  startFormation(type, ln, params) {
    if (!this.isConnected()) return;
    this.softStop();
    this.formation = type; this.formationLeader = ln; this.isMoving = true;
    if (params) {
      if (params.radius !== undefined) this.armySettings.circleRadius = params.radius;
      if (params.spacing !== undefined) this.armySettings.lineSpacing = params.spacing;
      if (params.perRow !== undefined) {
        if (type === 'shoulder') this.armySettings.shoulderPerRow = params.perRow;
        else if (type === 'shield') this.armySettings.shieldPerRow = params.perRow;
      }
      if (params.aggro !== undefined) this.armySettings.aggroRadius = params.aggro;
      if (params.attack !== undefined) this.armySettings.formationAttack = params.attack;
    }
    this._si('formation', () => {
      if (!this.isConnected() || !this.formation) { this.stopFormation(); return; }
      const leader = this.bot.players[this.formationLeader];
      if (!leader || !leader.entity) return;
      const lP = leader.entity.position, lY = leader.entity.yaw;
      const idx = this.id-1, total = this.totalBotCount||1;
      const sY = Math.sin(lY), cY = Math.cos(lY), dX = -sY, dZ = -cY, pX = cY, pZ = -sY;
      let tx = lP.x, tz = lP.z;
      switch (this.formation) {
        case 'line': { const s=this.armySettings.lineSpacing; tx=lP.x-dX*(2+idx*s); tz=lP.z-dZ*(2+idx*s); break; }
        case 'shoulder': { const pr=this.armySettings.shoulderPerRow,rg=this.armySettings.shoulderRowGap,s=this.armySettings.lineSpacing,row=(idx/pr)|0,col=idx%pr,rc=Math.min(pr,total-row*pr),h=(rc-1)/2; tx=lP.x+dX*(2+row*rg)+pX*(col-h)*s; tz=lP.z+dZ*(2+row*rg)+pZ*(col-h)*s; break; }
        case 'wing': { const s=this.armySettings.wingSpacing,side=idx%2===0?1:-1,row=((idx/2)|0)+1; tx=lP.x-dX*row*s+pX*side*row*(s*0.75); tz=lP.z-dZ*row*s+pZ*side*row*(s*0.75); break; }
        case 'circle': { const r=this.armySettings.circleRadius,angle=(idx/total)*6.2832; tx=lP.x+Math.cos(angle)*r; tz=lP.z+Math.sin(angle)*r; break; }
        case 'shield': { const pr=this.armySettings.shieldPerRow,rg=this.armySettings.shieldRowGap,row=(idx/pr)|0,col=idx%pr,rc=Math.min(pr,total-row*pr),h=(rc-1)/2; tx=lP.x+dX*(3+row*rg)+pX*(col-h)*1.2; tz=lP.z+dZ*(3+row*rg)+pZ*(col-h)*1.2; break; }
      }
      const dx = this.bot.entity.position.x-tx, dz = this.bot.entity.position.z-tz;
      if (dx*dx+dz*dz > 2.25) this.goto(new Vec3(tx,lP.y,tz), true);
      else { this.stopGoto(); try { this.bot.clearControlStates(); } catch(e) {} }
    }, 350);
    if (this.armySettings.formationAttack) {
      const aSq = this.armySettings.aggroRadius * this.armySettings.aggroRadius;
      this._si('formationCombat', () => {
        if (!this.isConnected() || !this.formation) { this._ci('formationCombat'); return; }
        const leader = this.bot.players[this.formationLeader];
        if (!leader || !leader.entity) return;
        let target = null, td = Infinity;
        for (const id in this.bot.entities) {
          const e = this.bot.entities[id];
          if (!this.isHostileEntity(e)) continue;
          if (this.dSq(leader.entity.position, e.position) > aSq) continue;
          const dtb = this.dSq(this.bot.entity.position, e.position);
          if (dtb < td) { target = e; td = dtb; }
        }
        if (target && td <= 16) this.smartAttack(target);
      }, 350);
    }
  }

  stopFormation() {
    this.formation = null; this.formationLeader = null;
    this._ci('formation'); this._ci('formationCombat');
    this.stopGoto(); this.isMoving = false;
  }

  startRoam(r) {
    if (!this.isConnected()) return;
    this.roaming = true; this.roamRadius = r || 20;
    this.roamCenter = this.bot.entity.position.clone(); this.isMoving = true;
    const pick = () => {
      if (!this.isConnected() || !this.roaming) return;
      const a = Math.random()*6.2832, d = Math.random()*this.roamRadius;
      this.goto(new Vec3((this.roamCenter.x+Math.cos(a)*d)|0, this.roamCenter.y|0, (this.roamCenter.z+Math.sin(a)*d)|0), false);
    };
    pick();
    this._si('roam', () => {
      if (!this.isConnected() || !this.roaming) { this.stopRoam(); return; }
      if (!this._intervals.goto) pick();
    }, 2500);
  }

  stopRoam() { this.roaming = false; this.roamCenter = null; this._ci('roam'); this.stopGoto(); this.isMoving = false; }

  startTakeover(ln, r) {
    if (!this.isConnected()) return;
    this.softStop();
    const leader = this.bot.players[ln];
    if (!leader || !leader.entity) return;
    this.takeover = true;
    this.takeoverRadius = r || this.armySettings.takeoverRadius;
    this.takeoverCenter = leader.entity.position.clone(); this.isMoving = true;
    const pick = () => {
      if (!this.isConnected() || !this.takeover) return;
      const a = Math.random()*6.2832, d = 3+Math.random()*(this.takeoverRadius-3);
      this.goto(new Vec3(this.takeoverCenter.x+Math.cos(a)*d, this.takeoverCenter.y, this.takeoverCenter.z+Math.sin(a)*d), false);
    };
    pick();
    this._si('takeover', () => {
      if (!this.isConnected() || !this.takeover) { this.stopTakeover(); return; }
      if (!this._intervals.goto) pick();
    }, 3500);
    this._si('takeoverCombat', () => {
      if (!this.isConnected() || !this.takeover) { this.stopTakeover(); return; }
      const rSq = this.takeoverRadius * this.takeoverRadius;
      let cl = null, cd = Infinity;
      for (const id in this.bot.entities) {
        const e = this.bot.entities[id];
        if (!this.isHostileEntity(e)) continue;
        if (this.dSq(this.takeoverCenter, e.position) > rSq) continue;
        const db = this.dSq(this.bot.entity.position, e.position);
        if (db < cd) { cl = e; cd = db; }
      }
      if (cl) {
        if (cd <= 12.25) { this.stopGoto(); try { this.bot.clearControlStates(); } catch(e) {} this.smartAttack(cl); }
        else this.goto(cl.position, true);
      }
    }, 350);
  }

  stopTakeover() {
    this.takeover = false; this.takeoverCenter = null;
    this._ci('takeover'); this._ci('takeoverCombat');
    this.stopGoto(); this.isMoving = false;
  }

  startMobFarm(mode) {
    if (!this.isConnected()) return;
    this.mobFarming = true;
    this.mobFarmMode = mode || 'move';
    this.lastAttackTime = 0;
    this.log('Mob farm: ' + this.mobFarmMode);

    let _moving = false;
    let _targetMobId = null;
    let _lastMobPos = null;

    const POLL_MS = 250;
    const MELEE_SQ = 9;    // 3 blocks — attack range
    const SEARCH_R = 20;   // search radius

    this._si('mobFarm', () => {
      if (!this.isConnected() || !this.mobFarming) { this.stopMobFarm(); return; }

      const botPos = this.bot.entity.position;

      // ── STATIC mode ───────────────────────────────────────────────────────
      if (this.mobFarmMode === 'static') {
        const mob = this.findNearestMob(botPos, 5);
        if (!mob || !mob.position) return;
        try {
          _tv.x = mob.position.x;
          _tv.y = mob.position.y + (mob.height || 1) * 0.5;
          _tv.z = mob.position.z;
          this.bot.lookAt(_tv, true);
        } catch(e) {}
        if (this.dSq(botPos, mob.position) <= MELEE_SQ && this.isAttackReady()) {
          try { this.bot.attack(mob); this.lastAttackTime = Date.now(); } catch(e) {}
        }
        return;
      }

      // ── MOVE mode ─────────────────────────────────────────────────────────
      const mob = this.findNearestMob(botPos, SEARCH_R);

      if (!mob || !mob.position) {
        if (_moving) {
          this._ci('goto');
          this._gotoTarget = null;
          try { this.bot.clearControlStates(); } catch(e) {}
          _moving = false; _targetMobId = null; _lastMobPos = null;
        }
        return;
      }

      const dSq = this.dSq(botPos, mob.position);

      if (dSq <= MELEE_SQ) {
        // ── In range: stop, face, attack ──────────────────────────────────
        if (_moving) {
          this._ci('goto');
          this._gotoTarget = null;
          try { this.bot.clearControlStates(); } catch(e) {}
          _moving = false;
        }
        try {
          _tv.x = mob.position.x;
          _tv.y = mob.position.y + (mob.height || 1) * 0.5;
          _tv.z = mob.position.z;
          this.bot.lookAt(_tv, true);
        } catch(e) {}
        if (this.isAttackReady()) {
          // Re-fetch by id to confirm still alive
          const live = this.bot.entities[mob.id];
          if (live && live.position && this.isMobEntity(live)) {
            try { this.bot.attack(live); this.lastAttackTime = Date.now(); } catch(e) {}
          } else {
            // id lookup failed — attack whatever findNearestMob returned directly
            try { this.bot.attack(mob); this.lastAttackTime = Date.now(); } catch(e) {}
          }
        }
        _targetMobId = mob.id;
        _lastMobPos = { x: mob.position.x, y: mob.position.y, z: mob.position.z };

      } else {
        // ── Out of range: move toward mob ─────────────────────────────────
        const mobMoved = _lastMobPos
          ? (Math.abs(_lastMobPos.x - mob.position.x) > 2 || Math.abs(_lastMobPos.z - mob.position.z) > 2)
          : true;
        const needMove = !_moving || _targetMobId !== mob.id || mobMoved;

        if (needMove) {
          this._ci('goto');
          this._gotoTarget = null;
          try { this.bot.clearControlStates(); } catch(e) {}

          // Stop 1.5 blocks short so we land inside melee range
          const dx = mob.position.x - botPos.x;
          const dz = mob.position.z - botPos.z;
          const dist = Math.sqrt(dx*dx + dz*dz) || 1;
          const stop = Math.max(0, dist - 1.5);
          const tx = botPos.x + (dx / dist) * stop;
          const tz = botPos.z + (dz / dist) * stop;

          _lastMobPos = { x: mob.position.x, y: mob.position.y, z: mob.position.z };
          _targetMobId = mob.id;
          _moving = true;

          this.goto(new Vec3(tx, mob.position.y, tz), false);
        }
      }
    }, POLL_MS);
  }

  stopMobFarm() {
    this.mobFarming = false;
    this._ci('mobFarm');
    this.stopGoto();
    try { if (this.bot) this.bot.clearControlStates(); } catch(e) {}
  }

  findBlockIds(n) {
    if (!this.mcData) return [];
    const t = n.toLowerCase(), r = [];
    for (const id in this.mcData.blocks) if (this.mcData.blocks[id].name.toLowerCase().indexOf(t) !== -1) r.push(this.mcData.blocks[id].id);
    return r;
  }

  async findBlock(n) {
    if (!this.isConnected() || !this.mcData) return null;
    try {
      const ids = this.findBlockIds(n);
      if (!ids.length) return null;
      return this.bot.findBlock({ matching: ids, maxDistance: 16, count: 1 }) || null;
    } catch(e) { return null; }
  }

  findNearbyBlocks(ids, md, c) {
    if (!this.isConnected()) return [];
    try { return this.bot.findBlocks({ matching: ids, maxDistance: md||16, count: c||6 }); } catch(e) { return []; }
  }

  sortBlocksByDistance(pos) {
    if (!pos.length) return pos;
    const eye = this.getEyePosition();
    if (!eye) return pos;
    return pos.sort((a,b) => this.dSq(eye,a)-this.dSq(eye,b));
  }

  canReachBlock(pos) {
    const eye = this.getEyePosition();
    if (!eye) return false;
    const dx=eye.x-(pos.x+0.5), dy=eye.y-(pos.y+0.5), dz=eye.z-(pos.z+0.5);
    if (dx*dx+dy*dy+dz*dz > 20.25) return false;
    if (pos.y+0.5-eye.y > 2.5) return false;
    return true;
  }

  async tryDigBlock(pos) {
    if (!this.isConnected()) return false;
    const block = this.bot.blockAt(pos);
    if (!block || block.name === 'air' || !this.bot.canDigBlock(block)) return false;
    try {
      this.stopGoto(); this.isMining = true; this.isMoving = false;
      this.bot.clearControlStates();
      const eye = this.getEyePosition();
      if (pos.y+0.5-(eye?eye.y:0) > 0.5) { this.bot.setControlState('jump', true); await this.sleep(150); }
      await this.bot.lookAt(new Vec3(pos.x+0.5,pos.y+0.5,pos.z+0.5), true);
      await this.sleep(60);
      await this.bot.dig(block, true);
      try { this.bot.setControlState('jump', false); } catch(e) {}
      this.isMining = false;
      return true;
    } catch(e) {
      try { this.bot.setControlState('jump', false); } catch(e2) {}
      this.isMining = false;
      return false;
    }
  }

  async moveToBlock(pos, timeout) {
    if (!this.isConnected()) return false;
    this.isMining = false; this.isMoving = true;
    this.goto(new Vec3(pos.x+0.5, this.bot.entity.position.y, pos.z+0.5), false);
    const to = timeout||8000, start = Date.now();
    while (Date.now()-start < to && this.farming && this.isConnected()) {
      await this.sleep(250);
      if (this.canReachBlock(pos)) { this.stopGoto(); return true; }
    }
    this.stopGoto();
    return this.canReachBlock(pos);
  }

  async goToBlock(n) {
    const b = await this.findBlock(n);
    if (!b) return;
    this.softStop(); this.isMoving = true;
    this.goto(new Vec3(b.position.x, this.bot.entity.position.y, b.position.z), false);
  }

  async startFarming(n) {
    if (!this.isConnected() || !this.mcData) return;
    const ids = this.findBlockIds(n);
    if (!ids.length) { this.log('No block: "' + n + '"', 'warn'); return; }
    this.farming = true; this.farmBlockName = n; this.farmStats = { mined: 0 };
    this.isMoving = true; this.isMining = false;
    this.io.emit('farmStatus', { id: this.id, farming: true, block: n });
    this.log('Farming: ' + n);
    await this.sleep(300);
    this._farmLoop();
  }

  async _farmLoop() {
    let fail = 0;
    const MAX_FAIL = 20;
    while (this.farming && this.isConnected()) {
      try {
        await this.sleep(200);
        if (!this.farming) break;
        const ids = this.findBlockIds(this.farmBlockName);
        let pos = this.findNearbyBlocks(ids, 16, 6);
        if (!pos.length) {
          pos = this.findNearbyBlocks(ids, 32, 3);
          if (!pos.length) { this.log('Farm done (' + this.farmStats.mined + ')'); this.stopFarming(); break; }
          this.sortBlocksByDistance(pos);
          this.goto(new Vec3(pos[0].x, this.bot.entity.position.y, pos[0].z), false);
          await this.sleep(5000);
          if (!this.farming) break;
          this.stopGoto();
          continue;
        }
        this.sortBlocksByDistance(pos);
        let mr = 0;
        for (let i = 0; i < pos.length; i++) {
          if (!this.farming || !this.isConnected()) break;
          if (!this.canReachBlock(pos[i])) continue;
          const b = this.bot.blockAt(pos[i]);
          if (!b || b.name === 'air' || !this.bot.canDigBlock(b)) continue;
          if (await this.tryDigBlock(pos[i])) { mr++; this.farmStats.mined++; fail=0; await this.sleep(250); }
        }
        if (mr > 0) continue;
        let mm = false;
        for (let i = 0; i < pos.length; i++) {
          if (!this.farming || !this.isConnected()) break;
          const b = this.bot.blockAt(pos[i]);
          if (!b || b.name === 'air' || !this.bot.canDigBlock(b)) continue;
          if (!(await this.moveToBlock(pos[i], 6000)) || !this.farming) continue;
          if (await this.tryDigBlock(pos[i])) {
            mm = true; this.farmStats.mined++; fail=0; await this.sleep(250);
            const np = this.findNearbyBlocks(ids, 5, 4);
            this.sortBlocksByDistance(np);
            for (let j = 0; j < np.length; j++) {
              if (!this.farming || !this.isConnected()) break;
              if (!this.canReachBlock(np[j])) continue;
              const nb = this.bot.blockAt(np[j]);
              if (!nb || nb.name === 'air' || !this.bot.canDigBlock(nb)) continue;
              if (await this.tryDigBlock(np[j])) { this.farmStats.mined++; await this.sleep(250); }
            }
            break;
          } else fail++;
        }
        if (!mm && mr === 0) {
          fail++;
          if (fail > MAX_FAIL) { this.log('Farm: too many failures, stopping', 'warn'); this.stopFarming(); break; }
          else if (fail > 5) {
            const a=Math.random()*6.2832, d=5+Math.random()*8;
            this.goto(new Vec3(this.bot.entity.position.x+Math.cos(a)*d, this.bot.entity.position.y, this.bot.entity.position.z+Math.sin(a)*d), false);
            await this.sleep(4000);
            if (!this.farming) break;
            this.stopGoto();
          } else await this.sleep(600);
        }
      } catch(e) { this.isMining = false; fail++; await this.sleep(2000); }
    }
    this.isMining = false; this.isMoving = false;
  }

  stopFarming() {
    this.farming = false; this.farmBlockName = null;
    this.isMoving = false; this.isMining = false;
    this.stopGoto();
    try { this.bot && this.bot.stopDigging(); } catch(e) {}
    this.io.emit('farmStatus', { id: this.id, farming: false, block: null });
  }

  async startAuto() {
    if (!this.isConnected() || !this.autoSteps.length) return;
    this.killSwitch();
    this.autoRunning = true; this.autoStepIndex = 0;
    this.log('Auto started (' + this.autoSteps.length + ' steps)');
    this.io.emit('autoStatus', { id:this.id, running:true, step:0, total:this.autoSteps.length });
    for (let i = 0; i < this.autoSteps.length; i++) {
      if (!this.autoRunning || !this.isConnected()) break;
      this.autoStepIndex = i;
      const step = this.autoSteps[i];
      this.io.emit('autoStatus', { id:this.id, running:true, step:i, total:this.autoSteps.length });
      try {
        if (step.type === 'chat') this.sendChat(step.value);
        else if (step.type === 'command') this.handleCommand('DashboardLeader', '#' + step.value);
        else if (step.type === 'wait') await this.sleep(parseInt(step.value)||1000);
        else if (step.type === 'move') {
          const dir = (step.value||'').toLowerCase(), dur = parseInt(step.duration)||1000;
          if (['forward','back','left','right'].indexOf(dir) !== -1) {
            this.bot.setControlState(dir, true);
            await this.sleep(dur);
            this.bot.setControlState(dir, false);
          }
        }
      } catch(e) {}
      if (this.autoRunning && i < this.autoSteps.length-1) await this.sleep(300);
    }
    this.autoRunning = false;
    this.log('Auto finished');
    this.io.emit('autoStatus', { id:this.id, running:false, step:0, total:this.autoSteps.length });
  }

  stopAuto() {
    this.autoRunning = false; this.autoStepIndex = 0;
    this.io.emit('autoStatus', { id:this.id, running:false, step:0, total:this.autoSteps.length });
  }

  selectSlot(s) {
    if (!this.isConnected()) return;
    const h = s >= 36 ? s-36 : s;
    if (h >= 0 && h <= 8) { this.bot.setQuickBarSlot(h); this.lastInventory = ''; }
  }

  async equipItem(s, d) {
    if (!this.isConnected()) return;
    try { const i = this.bot.inventory.slots[s]; if (i) { await this.bot.equip(i, d==='offhand'?'off-hand':d); this.lastInventory=''; } } catch(e) {}
  }

  async dropItem(s) {
    if (!this.isConnected()) return;
    try { const i = this.bot.inventory.slots[s]; if (i) { await this.bot.tossStack(i); this.lastInventory=''; } } catch(e) {}
  }

  async dropAll() {
    if (!this.isConnected()) return;
    try {
      const items = this.bot.inventory.items();
      for (let i = 0; i < items.length; i++) { await this.bot.tossStack(items[i]); await this.sleep(100); }
      this.lastInventory = '';
    } catch(e) {}
  }

  async moveItem(from, to) {
    if (!this.isConnected()) return;
    try {
      const i = this.bot.inventory.slots[from];
      if (!i) return;
      if (to >= 5 && to <= 8) await this.bot.equip(i, ['head','torso','legs','feet'][to-5]);
      else if (to === 45) await this.bot.equip(i, 'off-hand');
      else { await this.bot.clickWindow(from,0,0); await this.bot.clickWindow(to,0,0); }
      this.lastInventory = '';
    } catch(e) {}
  }

  sendHelp() {
    this.sendChat('Cmds: #say #follow #stop #kill #come #attack #chase #guard #pvp #sfl #sts #wing #circle #shield #takeover #mobfarm #roam #scatter #farm #goto #find #use #eat #slot #drop #dropall #annoy #spam #stopspam #auto #debug #pre #help | AI: %message');
  }

  handleCommand(sender, msg) {
    if (sender !== 'DashboardLeader' && !this._ilc(sender)) return;
    if (sender !== 'DashboardLeader' && this.isBlacklisted(sender)) return;
    const raw = msg.charAt(0) === '#' ? msg.slice(1).trim() : msg.trim();
    const tm = raw.match(/#(\d+)\s*$/);
    if (tm && parseInt(tm[1]) !== this.id) return;
    const cr = raw.replace(/#\d+\s*$/, '').trim();
    const si = cr.indexOf(' ');
    const cmd = (si === -1 ? cr : cr.substring(0, si)).toLowerCase();
    const argStr = si === -1 ? '' : cr.substring(si+1).trim();

    // Strip chained #commands from args — prevents "#mobfarm #start" running start as an arg
    const cleanArgStr = argStr.replace(/#\w+(\s|$)/g, '').trim();
    const args = cleanArgStr ? cleanArgStr.split(/\s+/) : [];
    const ln = this.cleanUsername(sender) || sender;

    switch (cmd) {
      case 'say': if (argStr) this.sendChat(argStr); break;
      case 'follow': this.cmdFollow(sender, args); break;
      case 'stop': case 'kill':
        this.persistentCommand = null;
        this.killSwitch();
        break;
      case 'attack': case 'hit': case 'punch':
        if (args.length) this.startChase(cleanArgStr);
        else this.attack();
        break;
      case 'use': case 'place': this.useItem(); break;
      case 'eat': case 'food': this.eat(); break;
      case 'guard': {
        const r = parseFloat(args[0]);
        this.softStop(); this.startGuard(ln, isNaN(r)?undefined:r);
        break;
      }
      case 'pvp': if (cleanArgStr) this.startPVP(cleanArgStr); break;
      case 'stoppvp': this.stopPVP(); break;
      case 'chase':
        if (cleanArgStr) { this.softStop(); this.startChase(cleanArgStr); }
        break;
      case 'left': this.look('left'); break;
      case 'right': this.look('right'); break;
      case 'up': this.look('up'); break;
      case 'down': this.look('down'); break;
      case 'jump': this.jump(); break;
      case 'find':
        if (cleanArgStr) this.findBlock(cleanArgStr).then(b => { if (b) this.log('Found ' + b.name + ' at ' + b.position.x + ',' + b.position.y + ',' + b.position.z); });
        break;
      case 'goto': case 'go':
        if (cleanArgStr) this.goToBlock(cleanArgStr);
        break;
      case 'farm':
        if (cleanArgStr) { this.softStop(); this.startFarming(cleanArgStr); }
        break;
      case 'stopfarm': this.stopFarming(); break;
      case 'mobfarm': case 'mf': {
        const mfArg = args[0] && !args[0].startsWith('#') ? args[0] : '';
        this.softStop();
        this.startMobFarm(mfArg.toUpperCase() === 'N' ? 'static' : 'move');
        break;
      }
      case 'stopmf': this.stopMobFarm(); break;
      case 'takeover': case 'to': {
        const r = parseFloat(args[0]) || this.armySettings.takeoverRadius;
        this.startTakeover(ln, r);
        break;
      }
      case 'auto': this.startAuto(); break;
      case 'stopauto': this.stopAuto(); break;
      case 'start': {
        if (this.persistentCommand) this.handleCommand(sender, '#' + this.persistentCommand);
        break;
      }
      case 'spam': {
        if (argStr) { if (!this.spamTexts.length) this.spamTexts = []; this.spamTexts.push(argStr); }
        if (this.spamTexts.length) this.startSpam(this.spamTexts, this.spamCooldown);
        break;
      }
      case 'stopspam': this.stopSpam(); break;
      case 'slot':
        if (args[0]) { const s = parseInt(args[0])-1; if (s >= 0 && s <= 8) this.selectSlot(s); }
        break;
      case 'drop': this.dropItem(36 + (this.bot.quickBarSlot||0)); break;
      case 'dropall': this.dropAll(); break;
      case 'help': this.sendHelp(); break;
      case 'annoy': {
        if (cleanArgStr) {
          const t = cleanArgStr.toLowerCase();
          if (!this.annoyTargets) this.annoyTargets = new Set();
          if (this.annoyTargets.has(t)) this.annoyTargets.delete(t);
          else this.annoyTargets.add(t);
        } else this.annoyAll = !this.annoyAll;
        break;
      }
      case 'debug': {
        const cfg = this.getLeaderConfig(sender);
        if (cfg) { cfg.debug = !cfg.debug; this.sendChat(cfg.debug?'Debug ON':'Debug OFF'); this.io.emit('leaderConfigs', this.leaderConfigs); }
        break;
      }
      case 'pre': case 'prefix': {
        if (args[0]) {
          const cfg = this.getLeaderConfig(sender);
          if (cfg) { cfg.prefix = args[0]; this.sendChat('Prefix: "' + args[0] + '"'); this.io.emit('leaderConfigs', this.leaderConfigs); }
        }
        break;
      }
      case 'aggro': {
        const v = parseFloat(args[0]);
        if (!isNaN(v) && v >= 1 && v <= 30) this.armySettings.aggroRadius = v;
        break;
      }
      case 'sfl': case 'line': { const s = parseFloat(args[0]); this.startFormation('line', ln, isNaN(s)?{}:{spacing:s}); break; }
      case 'sts': case 'shoulder': { const n = parseInt(args[0]); this.startFormation('shoulder', ln, isNaN(n)?{}:{perRow:Math.max(2,n)}); break; }
      case 'wing': case 'v': { const s = parseFloat(args[0]); this.startFormation('wing', ln, isNaN(s)?{}:{spacing:s}); break; }
      case 'circle': case 'surround': { const r = parseFloat(args[0]); this.startFormation('circle', ln, isNaN(r)?{}:{radius:r}); break; }
      case 'shield': case 'wall': { const n = parseInt(args[0]); this.startFormation('shield', ln, isNaN(n)?{}:{perRow:Math.max(2,n)}); break; }
      case 'scatter': this.softStop(); this.startRoam(parseInt(args[0])||15); break;
      case 'roam': this.softStop(); this.startRoam(parseInt(args[0])||20); break;
      case 'come': case 'here': {
        const lp = this.bot.players[ln];
        if (lp && lp.entity) { this.softStop(); this.isMoving=true; this.goto(lp.entity.position, false); }
        break;
      }
      case 'aistop': this.stopAITask(); break;
      default:
        if (this.isConnected()) { try { this.bot.chat('/' + cr + this.spamSuffix()); } catch(e) {} }
        break;
    }

    if (cmd !== 'stop' && cmd !== 'kill' && cmd !== 'start' && sender !== 'DashboardLeader') {
      this.persistentCommand = cmd + (cleanArgStr ? ' ' + cleanArgStr : '');
    }
  }
}

module.exports = BotManager;
