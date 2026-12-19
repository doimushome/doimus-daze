"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The plugin caches rotated tokens under DOIMUS_DATA; keep test writes out of
// the real ~/.doimus so a run cannot inherit or clobber a live session.
process.env.DOIMUS_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-daze-test-"));
test.after(() => fs.rmSync(process.env.DOIMUS_DATA, { recursive: true, force: true }));

// Provide fetch before requiring the plugin modules.
function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("DazeApi refreshes token and discovers chargers", async () => {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/oauth2/token")) {
      return jsonResponse(200, { access_token: "new-access", expires_in: 3600, refresh_token: "rotated-refresh" });
    }
    if (String(url).includes("cognito-idp.eu-central-1.amazonaws.com")) {
      return new Response(JSON.stringify({
        Username: "user@example.com",
        UserAttributes: [{ Name: "email", Value: "user@example.com" }],
      }), { status: 200, headers: { "Content-Type": "application/x-amz-json-1.1" } });
    }
    if (String(url).includes("/v3/users/") && String(url).includes("/networks")) {
      return jsonResponse(200, { data: [{ uid: "net1", name: "Home" }] });
    }
    if (String(url).includes("/v3/networks/net1/evses")) {
      return jsonResponse(200, { data: [{ serialNumber: "SER123", name: "Dazebox", lastMaxInstallationCurrent: 32000 }] });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const { DazeApi } = require("../daze-api");
  const api = new DazeApi({ refreshToken: "rtoken" }, () => {});
  const chargers = await api.discoverChargers();

  assert.equal(chargers.length, 1);
  assert.equal(chargers[0].serialNumber, "SER123");
  assert.equal(chargers[0].networkUid, "net1");
  assert.equal(api.tokens.accessToken, "new-access");
  assert.equal(api.tokens.refreshToken, "rotated-refresh");
  assert.ok(calls.some((c) => c.url.includes("/oauth2/token")));
});

test("DazeApi retries API call once after 401", async () => {
  let apiCalls = 0;
  let refreshCalls = 0;
  global.fetch = async (url) => {
    if (String(url).includes("/oauth2/token")) {
      refreshCalls += 1;
      return jsonResponse(200, { access_token: "fresh", expires_in: 3600 });
    }
    if (String(url).includes("/v3/sockets/SER1/remoteInfo")) {
      apiCalls += 1;
      if (apiCalls === 1) return jsonResponse(401, { message: "expired" });
      return jsonResponse(200, { data: { evseState: 1, chargeSession: null } });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const { DazeApi } = require("../daze-api");
  const api = new DazeApi({ refreshToken: "rt", accessToken: "old", tokenExpiry: Date.now() + 3600000 }, () => {});
  const info = await api.getRemoteInfo("SER1");

  assert.equal(info.evseState, 1);
  assert.equal(apiCalls, 2);
  assert.ok(refreshCalls >= 1);
});

test("DazeApi retries recharge sessions on the v4 base URL after 401", async () => {
  const calls = [];
  global.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("/oauth2/token")) {
      return jsonResponse(200, { access_token: "fresh", expires_in: 3600 });
    }
    if (u.includes("/v4/networks/net1/rechargeSessions")) {
      return calls.filter((c) => c.includes("/v4/")).length === 1
        ? jsonResponse(401, { message: "expired" })
        : jsonResponse(200, { data: { items: [] } });
    }
    throw new Error(`unexpected url ${u}`);
  };

  const { DazeApi } = require("../daze-api");
  const api = new DazeApi({ refreshToken: "rt" }, () => {});
  const sessions = await api.getRechargeSessions("net1", 10);

  assert.deepEqual(sessions, []);
  assert.equal(calls.filter((c) => c.includes("/v4/")).length, 2);
  assert.ok(calls.every((c) => !c.includes("/v3/networks/")));
});

test("plugin registers charger and handles on/max_power_kw commands", async () => {
  const commandBodies = [];
  const maxBodies = [];
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("cognito-idp")) {
      return new Response(JSON.stringify({
        Username: "user@example.com",
        UserAttributes: [{ Name: "email", Value: "user@example.com" }],
      }), { status: 200, headers: { "Content-Type": "application/x-amz-json-1.1" } });
    }
    if (u.includes("/oauth2/token")) return jsonResponse(200, { access_token: "tok", expires_in: 3600 });
    if (u.includes("/networks?includeStats=true")) return jsonResponse(200, { data: [{ uid: "net1", name: "Home" }] });
    if (u.includes("/networks/net1/evses")) {
      return jsonResponse(200, {
        data: [{ serialNumber: "SER123", name: "Dazebox", lastMaxInstallationCurrent: 32000, maxExternalChargingCurrentInMilliAmps: 16000 }],
      });
    }
    if (u.includes("/remoteInfo")) {
      return jsonResponse(200, {
        data: {
          evseState: 6,
          isPaused: true,
          instantPowerAsWatt: 0,
          maxExternalChargingCurrentInMilliAmps: 16000,
          chargeSession: { sessionId: 42, deliveredEnergyAsWattHour: 500 },
        },
      });
    }
    if (u.includes("/commands/playcharge")) {
      commandBodies.push(JSON.parse(init.body));
      return jsonResponse(200, { data: { ok: true } });
    }
    if (u.includes("/commands/pausecharge")) {
      commandBodies.push(JSON.parse(init.body));
      return jsonResponse(200, { data: { ok: true } });
    }
    if (u.includes("/commands/stopcharge")) {
      commandBodies.push(JSON.parse(init.body));
      return jsonResponse(200, { data: { ok: true } });
    }
    if (u.includes("/maxExternalChargingCurrent")) {
      maxBodies.push(JSON.parse(init.body));
      return jsonResponse(200, { data: { ok: true } });
    }
    throw new Error(`unexpected url ${u}`);
  };

  // Fresh module state
  delete require.cache[require.resolve("../index.js")];
  delete require.cache[require.resolve("../daze-api.js")];
  const plugin = require("../index.js");

  const registered = [];
  const updates = [];
  let commandHandler = null;
  let actionHandler = null;
  const api = {
    log: () => {},
    getConfig: () => ({ refreshToken: "rt", accessToken: "at", tokenExpiry: Date.now() + 3600000, pollInterval: 600, maxPowerKw: 7.4 }),
    registerDevice: (d) => registered.push(d),
    updateDeviceState: (id, state) => updates.push({ id, state }),
    onCommand: (fn) => { commandHandler = fn; return () => { commandHandler = null; }; },
    onAction: (fn) => { actionHandler = fn; return () => { actionHandler = null; }; },
  };

  await plugin.start(api.getConfig(), api);

  assert.ok(registered.length >= 1, "device registered");
  assert.equal(registered[0].type, "car_charger");
  assert.ok(registered[0].capabilities.includes("on"));
  assert.ok(registered[0].capabilities.includes("max_power_kw"));
  // pause/resume/stop stay commandable for automations even though only the
  // Charging toggle (and, while a session is live, Stop) is shown in the UI.
  assert.ok(registered[0].capabilities.includes("pause"));
  assert.ok(registered[0].capabilities.includes("resume"));
  assert.ok(registered[0].capabilities.includes("stop"));
  const stepper = registered[0].metadata.ui.sections[0].rows.find((r) => r.key === "max_power_kw");
  assert.equal(stepper.unit, "kW");
  assert.equal(stepper.max, 7.3);

  // Allow initial poll to complete. The poll resolves the charger's status
  // (unknown -> paused), which re-registers the device to push the
  // status-aware descriptor, so the state can arrive on either path.
  await new Promise((r) => setTimeout(r, 50));
  const last = updates.length
    ? updates[updates.length - 1].state
    : registered[registered.length - 1].state;
  assert.ok(last, "state updated");
  assert.equal(last.max_current, 16);
  assert.equal(last.max_power_kw, 3.7);

  // The mock charger reports a paused session (evseState 6 + isPaused), so the
  // status-aware descriptor offers exactly: Charging toggle, Stop button next.
  // No standalone Pause/Resume buttons, whatever the state.
  const latest = registered[registered.length - 1];
  const rows = latest.metadata.ui.sections[0].rows;
  const toggle = rows.find((r) => r.key === "on");
  assert.equal(toggle.type, "toggle");
  assert.equal(toggle.label, "Charging");
  assert.equal(rows.find((r) => r.key === "pause"), undefined);
  assert.equal(rows.find((r) => r.key === "resume"), undefined);
  const stopButton = rows.find((r) => r.key === "stop");
  assert.equal(stopButton.type, "button");
  assert.equal(last.pause, true);
  assert.equal(last.on, false);

  // The toggle drives the Daze play/pause commands against the live session.
  await commandHandler(latest.id, "on", true);
  assert.equal(commandBodies[0].evseSerialNumber, "SER123");
  assert.equal(commandBodies[0].sessionId, 42);

  await commandHandler(latest.id, "on", false);
  assert.equal(commandBodies[1].evseSerialNumber, "SER123");
  assert.equal(commandBodies[1].sessionId, 42);

  // Automation-facing command keys keep working without UI rows.
  await commandHandler(latest.id, "pause", true);
  assert.equal(commandBodies[2].evseSerialNumber, "SER123");
  assert.equal(commandBodies[2].sessionId, 42);

  await commandHandler(latest.id, "resume", true);
  assert.equal(commandBodies[3].evseSerialNumber, "SER123");
  assert.equal(commandBodies[3].sessionId, 42);

  await commandHandler(latest.id, "stop", true);
  assert.equal(commandBodies[4].evseSerialNumber, "SER123");
  assert.equal(commandBodies[4].sessionId, 42);

  await commandHandler(registered[0].id, "max_power_kw", 4.6);
  assert.equal(maxBodies[0].evseSerialNumber, "SER123");
  assert.equal(maxBodies[0].maxExternalChargingCurrentInMilliAmps, 20000);

  // The configured cap wins over a request that exceeds it.
  await plugin.setConfig({ ...api.getConfig(), maxPowerKw: 5 });
  await commandHandler(registered[registered.length - 1].id, "max_power_kw", 7.4);
  assert.equal(maxBodies[1].maxExternalChargingCurrentInMilliAmps, 21000);

  const result = await actionHandler("testConfig");
  assert.equal(result.ok, true);

  plugin.stop();
});

test("idle charger offers only the Charging toggle — no Stop, no Pause/Resume", async () => {
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes("cognito-idp")) {
      return new Response(JSON.stringify({
        Username: "user@example.com",
        UserAttributes: [{ Name: "email", Value: "user@example.com" }],
      }), { status: 200, headers: { "Content-Type": "application/x-amz-json-1.1" } });
    }
    if (u.includes("/oauth2/token")) return jsonResponse(200, { access_token: "tok", expires_in: 3600 });
    if (u.includes("/networks?includeStats=true")) return jsonResponse(200, { data: [{ uid: "net1", name: "Home" }] });
    if (u.includes("/networks/net1/evses")) {
      return jsonResponse(200, { data: [{ serialNumber: "SER999", name: "Dazebox", lastMaxInstallationCurrent: 32000 }] });
    }
    if (u.includes("/remoteInfo")) {
      return jsonResponse(200, { data: { evseState: 1, chargeSession: null } });
    }
    throw new Error(`unexpected url ${u}`);
  };

  delete require.cache[require.resolve("../index.js")];
  delete require.cache[require.resolve("../daze-api.js")];
  const plugin = require("../index.js");

  const registered = [];
  const api = {
    log: () => {},
    getConfig: () => ({ refreshToken: "rt", accessToken: "at", tokenExpiry: Date.now() + 3600000, pollInterval: 600 }),
    registerDevice: (d) => registered.push(d),
    updateDeviceState: () => {},
    onCommand: () => () => {},
    onAction: () => () => {},
  };

  await plugin.start(api.getConfig(), api);
  await new Promise((resolve) => setTimeout(resolve, 50));

  const rows = registered[registered.length - 1].metadata.ui.sections[0].rows;
  assert.equal(rows.find((r) => r.key === "on").type, "toggle");
  assert.equal(rows.find((r) => r.key === "stop"), undefined);
  assert.equal(rows.find((r) => r.key === "pause"), undefined);
  assert.equal(rows.find((r) => r.key === "resume"), undefined);
  assert.ok(rows.find((r) => r.key === "max_power_kw"));

  plugin.stop();
});

test("plugin publishes normalized charge history from Daze recharge sessions", async () => {
  let sessionCalls = 0;
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("cognito-idp")) {
      return new Response(JSON.stringify({
        Username: "user@example.com",
        UserAttributes: [{ Name: "email", Value: "user@example.com" }],
      }), { status: 200, headers: { "Content-Type": "application/x-amz-json-1.1" } });
    }
    if (u.includes("/oauth2/token")) return jsonResponse(200, { access_token: "tok", expires_in: 3600 });
    if (u.includes("/networks?includeStats=true")) return jsonResponse(200, { data: [{ uid: "net1", name: "Home" }] });
    if (u.includes("/v3/networks/net1/evses")) {
      return jsonResponse(200, { data: [{ serialNumber: "SER123", name: "Dazebox", lastMaxInstallationCurrent: 32000 }] });
    }
    if (u.includes("/v4/networks/net1/rechargeSessions")) {
      sessionCalls += 1;
      return jsonResponse(200, {
        data: {
          items: [
            {
              id: "s1",
              startDate: "2026-08-24T08:34:07Z",
              endDate: "2026-08-24T08:54:34Z",
              chargeTime: "00:20:10",
              totEnergy: 1163,
              averagePow: 3460,
              isAveragePowValid: true,
            },
            {
              id: "s2",
              startDate: "2026-08-23T10:00:00Z",
              endDate: "2026-08-23T11:00:00Z",
              energyInWh: 7200,
            },
            { id: "s3", startDate: "2026-08-25T10:00:00Z", endDate: null, totEnergy: 1000 },
          ],
        },
      });
    }
    if (u.includes("/remoteInfo")) {
      return jsonResponse(200, { data: { evseState: 1, chargeSession: null } });
    }
    throw new Error(`unexpected url ${u}`);
  };

  delete require.cache[require.resolve("../index.js")];
  delete require.cache[require.resolve("../daze-api.js")];
  const plugin = require("../index.js");

  const updates = [];
  const api = {
    log: () => {},
    getConfig: () => ({ refreshToken: "rt", accessToken: "at", tokenExpiry: Date.now() + 3600000, pollInterval: 600 }),
    registerDevice: () => {},
    updateDeviceState: (id, state) => updates.push({ id, state }),
    onCommand: () => () => {},
    onAction: () => () => {},
  };

  await plugin.start(api.getConfig(), api);
  await new Promise((resolve) => setTimeout(resolve, 50));

  const chargeUpdates = updates.filter((entry) => typeof entry.state.charges === "string");
  assert.equal(sessionCalls, 1);
  assert.equal(chargeUpdates.length, 1);
  assert.deepEqual(JSON.parse(chargeUpdates[0].state.charges), [
    { id: "s1", start: "2026-08-24T08:34:07Z", durationSec: 1210, kwh: 1.16, avgKw: 3.46 },
    { id: "s2", start: "2026-08-23T10:00:00Z", durationSec: 3600, kwh: 7.2, avgKw: 7.2 },
  ]);

  plugin.stop();
});
