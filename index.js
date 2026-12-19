"use strict";

const { DazeApi } = require("./daze-api");

let savedApi = null;
let disposeCommand = null;
let disposeAction = null;
let pollTimer = null;
let pollIntervalMs = 30000;
const CHARGES_LIMIT = 10;
const CHARGES_REFRESH_MS = 5 * 60 * 1000;
let maxPowerKw = 7.4;
let stopping = false;
let client = null;

// deviceId -> { networkUid, serialNumber, name, sessionId, minA, maxA }
const devices = new Map();

function log(level, msg) {
  if (!savedApi || stopping) return;
  try {
    savedApi.log(level, msg);
  } catch (_) {}
}

function safeId(serial) {
  return `daze-${String(serial).replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function scalars(source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (v == null) continue;
    if (typeof v === "object") continue;
    out[k] = v;
  }
  return out;
}

function mergeData(remoteInfo, evseRecord) {
  const remote = remoteInfo && typeof remoteInfo === "object" ? remoteInfo : {};
  const evse = evseRecord && typeof evseRecord === "object" ? evseRecord : {};
  const merged = {};
  Object.assign(merged, scalars(evse));
  if (Array.isArray(evse.sockets) && evse.sockets[0] && typeof evse.sockets[0] === "object") {
    Object.assign(merged, scalars(evse.sockets[0]));
  }
  Object.assign(merged, scalars(remote));
  const session = remote.chargeSession && typeof remote.chargeSession === "object" ? remote.chargeSession : null;
  if (session) Object.assign(merged, scalars(session));
  return { merged, session };
}

function deriveStatus(data, session) {
  if (data.active === false) return "offline";
  if (data.evseSystemError) return "error";
  if (data.isPaused || data.isScheduledPaused || data.isSmartTariffPaused) return "paused";
  const state = data.evseState != null ? data.evseState : data.lastStatus;
  if (state === 3) return "charging";
  if (state === 5) return "waiting_for_ev";
  if (state === 6) return "paused";
  if (state === 1) return "idle";
  // Fallback: infer from session/power when numeric state is unknown.
  if (session && (toNumber(data.instantPowerAsWatt) || 0) > 0) return "charging";
  if (state == null) return "unknown";
  return "idle";
}

function clampCurrentA(value, minA, maxA) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  return Math.max(minA, Math.min(maxA, rounded));
}

function boundsFromMerged(merged, fallbackMinA = 6, fallbackMaxA = 32) {
  const installMa =
    toNumber(merged.lastMaxInstallationCurrent) ||
    toNumber(merged.maxExternalChargingCurrentInMilliAmps) ||
    toNumber(merged.lastMaxChargingCurrent);
  let maxA = installMa != null ? Math.round(installMa / 1000) : fallbackMaxA;
  if (!Number.isFinite(maxA) || maxA <= 0) maxA = fallbackMaxA;
  maxA = Math.max(6, Math.min(64, maxA));
  let minA = fallbackMinA;
  if (!Number.isFinite(minA) || minA < 6) minA = 6;
  if (minA > maxA) minA = 6;
  return { minA, maxA };
}

function voltageFor(meta) {
  const v = meta && meta.voltageV;
  return Number.isFinite(v) && v > 0 ? v : 230;
}

function roundKw(value, mode = "round") {
  const fn = mode === "floor" ? Math.floor : Math.round;
  return fn(value * 10) / 10;
}

function chargeDurationSeconds(session) {
  if (typeof session.chargeTime === "string") {
    const parts = session.chargeTime.split(":").map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite)) {
      const seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
      if (seconds > 0) return seconds;
    }
  }
  const start = Date.parse(session.startDate);
  const end = Date.parse(session.endDate);
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) return (end - start) / 1000;
  return null;
}

function normalizeCharges(sessions) {
  if (!Array.isArray(sessions)) return [];
  const charges = [];
  for (const session of sessions) {
    if (!session || typeof session !== "object" || !session.endDate) continue;
    const energyWh = toNumber(session.totEnergy != null ? session.totEnergy : session.energyInWh);
    if (energyWh == null || energyWh <= 0) continue;
    const durationSec = chargeDurationSeconds(session);
    if (durationSec == null) continue;
    const kwh = Math.round(energyWh / 10) / 100;
    const reportedW = session.isAveragePowValid === false ? null : toNumber(session.averagePow);
    const watts = reportedW != null && reportedW > 0 ? reportedW : kwh * 1000 / (durationSec / 3600);
    const avgKw = Math.round(watts / 10) / 100;
    if (!Number.isFinite(avgKw) || avgKw <= 0) continue;
    charges.push({
      id: session.id || session.sessionUid || `${session.startDate || ""}-${session.endDate}`,
      start: typeof session.startDate === "string" ? session.startDate : null,
      durationSec: Math.round(durationSec),
      kwh,
      avgKw,
    });
  }
  charges.sort((a, b) => String(b.start || "").localeCompare(String(a.start || "")));
  return charges.slice(0, CHARGES_LIMIT);
}

function publishCharges(api, id, meta) {
  if (!meta.charges) return;
  const snapshot = JSON.stringify(meta.charges);
  if (snapshot === meta.chargesEmitted) return;
  meta.chargesEmitted = snapshot;
  api.updateDeviceState(id, { charges: snapshot });
}

function powerBounds(meta) {
  const volts = voltageFor(meta);
  const minA = (meta && meta.minA) || 6;
  const maxA = (meta && meta.maxA) || 32;
  const minKw = roundKw((minA * volts) / 1000);
  const hardwareMaxKw = roundKw((maxA * volts) / 1000, "floor");
  const maxKw = Math.max(minKw, roundKw(Math.min(hardwareMaxKw, maxPowerKw), "floor"));
  return { minKw, maxKw, volts };
}

function ampsFromKw(kw, volts) {
  return Math.floor(kw * 10000 / volts) / 10;
}

function stateFromData(remoteInfo, evseRecord, meta) {
  const { merged, session } = mergeData(remoteInfo, evseRecord);
  const status = deriveStatus(merged, session);
  const on = status === "charging" || status === "waiting_for_ev";
  const online = status !== "offline";
  const powerW = toNumber(merged.instantPowerAsWatt);
  const energyWh = toNumber(merged.deliveredEnergyAsWattHour);
  const currentMa = toNumber(merged.lastChargingCurrentInstantL1);
  const voltageV = toNumber(merged.lastACVoltageL1);
  const limitMa =
    toNumber(merged.maxExternalChargingCurrentInMilliAmps) ||
    toNumber(merged.lastMaxChargingCurrent);
  const sessionId = session && typeof session.sessionId === "number" ? session.sessionId : null;

  const state = {
    on,
    pause: status === "paused",
    online,
    outlet_in_use: on,
    connector_status: status,
  };
  if (powerW != null) state.power = Math.max(0, powerW);
  if (energyWh != null) state.session_energy_wh = Math.max(0, energyWh);
  if (currentMa != null) state.current = Math.max(0, currentMa / 1000); // A
  if (voltageV != null) state.voltage = Math.max(0, voltageV);
  if (limitMa != null) {
    const a = Math.round(limitMa / 1000);
    state.max_current = clampCurrentA(a, meta.minA || 6, meta.maxA || 32) || a;
    const { minKw, maxKw, volts } = powerBounds({ ...meta, voltageV: voltageV || meta.voltageV });
    state.max_power_kw = Math.min(maxKw, Math.max(minKw, roundKw(state.max_current * volts / 1000)));
  }
  const gridMa = toNumber(merged.lastSupplyGridInstantCurrentL1);
  if (gridMa != null) state.grid_current = Math.max(0, gridMa / 1000); // A
  const gridMaxW = toNumber(merged.supplyGridMaxPower);
  if (gridMaxW != null) state.grid_max_power_kw = roundKw(Math.max(0, gridMaxW) / 1000);
  const boardTemp = toNumber(merged.lastBoardL1Temperature);
  if (boardTemp != null) state.board_temperature = boardTemp;
  const caseTemp = toNumber(merged.lastCaseTemperature);
  if (caseTemp != null) state.case_temperature = caseTemp;
  if (typeof merged.softwareVersion === "string") state.software_version = merged.softwareVersion;
  if (typeof merged.firmwareVersion === "string") state.firmware_version = merged.firmwareVersion;
  if (typeof merged.warrantyExpiration === "string") state.warranty_expires = merged.warrantyExpiration.slice(0, 10);

  const bounds = boundsFromMerged(merged, meta.minA, meta.maxA);
  return { publicState: state, status, sessionId, bounds, voltageV };
}

function chargingControls(meta) {
  // One charging switch plus, while a session is live, a Stop button. The app
  // renders descriptor rows statically, so the descriptor is re-pushed on
  // every status change (see pollOnce): offering Pause while idle, or Stop
  // with no session to stop, is the nonsense this avoids.
  const controls = [{ type: "toggle", key: "on", label: "Charging" }];
  if (meta.status === "charging" || meta.status === "paused" || meta.status === "waiting_for_ev") {
    controls.push({ type: "button", key: "stop", label: "Stop charging", value: true });
  }
  return controls;
}

function uiDescriptor(meta) {
  const { minKw, maxKw } = powerBounds(meta);
  return {
    sections: [
      {
        title: "EV Charger",
        rows: [
          ...chargingControls(meta),
          { type: "stepper", key: "max_power_kw", label: "Max power", min: minKw, max: maxKw, step: 0.1, unit: "kW" },
          { type: "value", key: "connector_status", label: "Status" },
          { type: "value", key: "power", label: "Power", unit: "W" },
          { type: "value", key: "session_energy_wh", label: "Session energy", unit: "Wh" },
          { type: "value", key: "current", label: "Current", unit: "A" },
          { type: "value", key: "voltage", label: "Voltage", unit: "V" },
          { type: "value", key: "max_current", label: "Current limit", unit: "A" },
          { type: "value", key: "grid_current", label: "Grid current", unit: "A" },
          { type: "value", key: "grid_max_power_kw", label: "Grid max power", unit: "kW" },
          { type: "value", key: "board_temperature", label: "Board temperature", unit: "°C" },
          { type: "value", key: "case_temperature", label: "Case temperature", unit: "°C" },
          { type: "value", key: "software_version", label: "Software version" },
          { type: "value", key: "firmware_version", label: "Firmware version" },
          { type: "value", key: "warranty_expires", label: "Warranty expires" },
        ],
      },
    ],
  };
}

async function ensureClient() {
  const config = (savedApi && savedApi.getConfig && savedApi.getConfig()) || {};
  if (!config.refreshToken && !config.accessToken) {
    throw new Error("Enter your Daze refresh token (recommended) or access token in the plugin settings.");
  }
  if (!client) {
    client = new DazeApi(config, (level, msg) => log(level, msg));
  }
  return client;
}

const CAPABILITIES = [
  "on", "pause", "resume", "stop", "online", "outlet_in_use", "connector_status", "power",
  "session_energy_wh", "current", "voltage", "max_current", "max_power_kw", "charges",
  "grid_current", "grid_max_power_kw", "board_temperature", "case_temperature",
  "software_version", "firmware_version", "warranty_expires",
];

async function registerDevices(api) {
  const c = await ensureClient();
  const chargers = await c.discoverChargers();
  const seen = new Set();

  for (const charger of chargers) {
    const id = safeId(charger.serialNumber);
    seen.add(id);
    const existing = devices.get(id);
    const evse = charger.evse || {};
    const bounds = boundsFromMerged(evse, existing ? existing.minA : 6, existing ? existing.maxA : 32);
    const meta = {
      networkUid: charger.networkUid,
      networkName: charger.networkName,
      serialNumber: charger.serialNumber,
      name: charger.name,
      sessionId: existing ? existing.sessionId : null,
      charges: existing ? existing.charges : null,
      chargesEmitted: existing ? existing.chargesEmitted : null,
      chargesFetchedAt: existing ? existing.chargesFetchedAt : 0,
      lastSessionId: existing ? existing.lastSessionId : null,
      status: existing ? existing.status : "unknown",
      minA: bounds.minA,
      maxA: bounds.maxA,
      voltageV: toNumber(evse.lastACVoltageL1) || (existing && existing.voltageV) || 230,
    };

    api.registerDevice({
      id,
      name: charger.name,
      type: "car_charger",
      capabilities: CAPABILITIES,
      state: existing ? {} : {
        pause: false,
        online: true,
        outlet_in_use: false,
        connector_status: "unknown",
      },
      metadata: { icon: "car_charger", ui: uiDescriptor(meta), network: charger.networkName || undefined },
    });
    if (!existing) log("info", `[Daze] Registered charger ${charger.name} (${charger.serialNumber})`);

    devices.set(id, meta);
  }

  const staleIds = [...devices.keys()].filter((id) => !seen.has(id));
  for (const id of staleIds) devices.delete(id);
}

async function pollOnce(api) {
  if (stopping || !api) return;
  const c = await ensureClient();
  for (const [id, meta] of devices) {
    if (stopping) return;
    let sessionEnded = false;
    try {
      const [remoteInfo, evseRecord] = await Promise.all([
        c.getRemoteInfo(meta.serialNumber),
        c.getEvseRecord(meta.networkUid, meta.serialNumber),
      ]);
      const { publicState, status, sessionId, bounds, voltageV } = stateFromData(remoteInfo, evseRecord, meta);
      meta.sessionId = sessionId;
      sessionEnded = meta.lastSessionId != null && sessionId == null;
      meta.lastSessionId = sessionId;
      // The descriptor is static UI state: when charging activity starts or
      // ends, the available controls change, so re-register to push the new
      // descriptor (see chargingControls). Same trigger as a bounds change.
      const statusChanged = status !== meta.status;
      meta.status = status;
      const voltageChanged = voltageV != null && voltageV > 0 && Math.round(voltageV) !== Math.round(meta.voltageV);
      if (voltageChanged) meta.voltageV = voltageV;
      const state = { ...publicState };
      if (meta.chargesEmitted) state.charges = meta.chargesEmitted;
      if (statusChanged || (bounds && (bounds.minA !== meta.minA || bounds.maxA !== meta.maxA)) || voltageChanged) {
        if (bounds) {
          meta.minA = bounds.minA;
          meta.maxA = bounds.maxA;
        }
        api.registerDevice({
          id,
          name: meta.name,
          type: "car_charger",
          capabilities: CAPABILITIES,
          state,
          metadata: { icon: "car_charger", ui: uiDescriptor(meta), network: meta.networkName || undefined },
        });
      } else {
        api.updateDeviceState(id, state);
      }
    } catch (err) {
      log("debug", `[Daze] Poll error for ${meta.serialNumber}: ${err.message}`);
      try {
        api.updateDeviceState(id, { online: false, connector_status: "offline" });
      } catch (_) {}
    }
    if (stopping || !meta.networkUid) continue;
    const stale = Date.now() - meta.chargesFetchedAt >= CHARGES_REFRESH_MS;
    if (!sessionEnded && !stale) continue;
    try {
      const sessions = await c.getRechargeSessions(meta.networkUid, CHARGES_LIMIT);
      meta.charges = normalizeCharges(sessions);
      meta.chargesFetchedAt = Date.now();
      publishCharges(api, id, meta);
    } catch (err) {
      log("debug", `[Daze] Charge history error for ${meta.serialNumber}: ${err.message}`);
    }
  }
}

function scheduleNext() {
  if (stopping) return;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  pollTimer = setTimeout(async () => {
    if (stopping) return;
    try {
      await pollOnce(savedApi);
    } catch (err) {
      log("debug", `[Daze] Poll cycle error: ${err.message}`);
    } finally {
      scheduleNext();
    }
  }, pollIntervalMs);
  pollTimer?.unref?.();
}

async function testConfig() {
  try {
    const c = await ensureClient();
    const user = await c.getUserInfo();
    const chargers = await c.discoverChargers();
    const who = user.email || user.username || "Daze account";
    if (chargers.length === 0) {
      return { ok: true, message: `Signed in as ${who}, but no chargers were found on this account.` };
    }
    const names = chargers.slice(0, 5).map((ch) => ch.name || ch.serialNumber).join(", ");
    const extra = chargers.length > 5 ? ` (+${chargers.length - 5} more)` : "";
    return { ok: true, message: `Signed in as ${who}. Found ${chargers.length} charger(s): ${names}${extra}.` };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

function pollSoon() {
  setTimeout(() => {
    pollOnce(savedApi).catch(() => {});
  }, 5000).unref?.();
}

// The Charging toggle: on starts/resumes, off pauses (the session stays
// resumable — ending it for good is the Stop button). Pause/resume/stop
// also remain commandable keys for automations that already use them.
const CHARGE_COMMANDS = {
  on: {
    label: "Charging toggle",
    run: (c, meta, value) =>
      value ? c.startCharge(meta.serialNumber, meta.sessionId) : c.pauseCharge(meta.serialNumber, meta.sessionId),
  },
  pause: { label: "Pause", run: (c, meta) => c.pauseCharge(meta.serialNumber, meta.sessionId) },
  resume: { label: "Resume", run: (c, meta) => c.startCharge(meta.serialNumber, meta.sessionId) },
  stop: { label: "Stop", run: (c, meta) => c.stopCharge(meta.serialNumber, meta.sessionId) },
};

async function handleCommand(deviceId, key, value) {
  const meta = devices.get(deviceId);
  if (!meta) return;
  const c = await ensureClient();

  const command = CHARGE_COMMANDS[key];
  if (command) {
    try {
      await command.run(c, meta, value);
      pollSoon();
    } catch (err) {
      log("warn", `[Daze] ${command.label} failed for ${meta.serialNumber}: ${err.message}`);
      throw err;
    }
    return;
  }

  if (key === "max_power_kw") {
    const kw = Number(value);
    if (!Number.isFinite(kw)) throw new Error("Invalid max power value");
    const { minKw, maxKw, volts } = powerBounds(meta);
    const cappedKw = Math.min(maxKw, Math.max(minKw, roundKw(kw)));
    const amps = Math.max(meta.minA || 6, Math.min(meta.maxA || 32, Math.floor(ampsFromKw(cappedKw, volts))));
    try {
      await c.setMaxChargingCurrent(meta.serialNumber, amps * 1000);
      try {
        savedApi.updateDeviceState(deviceId, { max_power_kw: cappedKw, max_current: amps });
      } catch (_) {}
      pollSoon();
    } catch (err) {
      log("warn", `[Daze] Setting max power failed for ${meta.serialNumber}: ${err.message}`);
      throw err;
    }
  }
}

module.exports = {
  async start(config, api) {
    stopping = false;
    savedApi = api;
    client = null;
    devices.clear();

    disposeAction = api.onAction(async (action) => {
      if (action === "testConfig") return testConfig();
      throw new Error(`unknown action: ${action}`);
    });

    disposeCommand = api.onCommand(async (deviceId, key, value) => {
      await handleCommand(deviceId, key, value);
    });

    if (!config || (!config.refreshToken && !config.accessToken)) {
      log("warn", "[Daze] Enter your Daze refresh token (recommended) or access token in the plugin settings.");
      return;
    }

    pollIntervalMs = Math.max(10, Number(config.pollInterval) || 30) * 1000;
    const configuredKw = Number(config.maxPowerKw);
    maxPowerKw = Number.isFinite(configuredKw) && configuredKw > 0 ? configuredKw : 7.4;

    try {
      await registerDevices(api);
    } catch (err) {
      log("error", `[Daze] Could not load chargers: ${err.message}`);
      return;
    }

    try {
      await pollOnce(api);
    } catch (err) {
      log("debug", `[Daze] Initial poll error: ${err.message}`);
    }

    scheduleNext();
    log("info", "[Daze] Plugin started");
  },

  async setConfig(config) {
    const api = savedApi;
    if (!api) return;
    this.stop();
    await this.start(config, api);
  },

  stop() {
    stopping = true;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (disposeCommand) {
      try { disposeCommand(); } catch (_) {}
      disposeCommand = null;
    }
    if (disposeAction) {
      try { disposeAction(); } catch (_) {}
      disposeAction = null;
    }
    client = null;
    devices.clear();
    savedApi = null;
  },
};
