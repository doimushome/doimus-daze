"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const API_BASE_URL = "https://webapi.dazeservice.com/v3";
const API_V4_BASE_URL = "https://webapi.dazeservice.com/v4";
const COGNITO_BASE_URL = "https://daze.auth.eu-central-1.amazoncognito.com";
const COGNITO_IDP_URL = "https://cognito-idp.eu-central-1.amazonaws.com/";
const GET_USER_TARGET = "AWSCognitoIdentityProviderService.GetUser";
const GET_USER_CONTENT_TYPE = "application/x-amz-json-1.1";
const CLIENT_ID = "4m0rp7oqarbrc3hn67ivvonba8";
const REDIRECT_URI = "https://webportal.dazeservice.com/authentication/callback";
const EXPIRY_BUFFER_MS = 60 * 1000;

// Cognito rotates the refresh token on every refresh, so the newest one only
// exists in memory unless it is written down: after a hub restart the plugin
// would present the stale token from its config and be signed out. The file
// records the config token the chain started from ("seed"): while the config
// still holds that seed the cached rotation wins, and once the user signs in
// again the config changes and takes over.
function tokenCachePath() {
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, "doimus-daze-tokens.json");
}

function loadCachedTokens() {
  try {
    const raw = JSON.parse(fs.readFileSync(tokenCachePath(), "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch (_) {
    return {};
  }
}

function saveCachedTokens(seed, refreshToken, accessToken) {
  const file = tokenCachePath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ seed, refreshToken, accessToken }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (_) {
    /* the tokens then only last for this process */
  }
}


function flattenAttributes(payload) {
  const attrs = {};
  for (const attr of payload.UserAttributes || []) {
    if (attr && attr.Name) attrs[attr.Name] = attr.Value;
  }
  if (payload.Username) attrs.username = payload.Username;
  return attrs;
}

function truncate(str, max = 200) {
  const s = String(str == null ? "" : str);
  return s.length > max ? s.slice(0, max) + "…" : s;
}

class DazeApi {
  constructor(config, logger) {
    this._log = typeof logger === "function" ? logger : () => {};
    const cfgRefresh = (config && config.refreshToken) || "";
    const cfgAccess = (config && config.accessToken) || "";
    const cached = cfgRefresh && loadCachedTokens();
    const cachedValid = cached && cached.seed === cfgRefresh;
    this._accessToken = cfgAccess || (cachedValid && cached.accessToken) || "";
    this._refreshToken = cfgRefresh || (cached && cached.refreshToken) || "";
    this._seed = cfgRefresh || this._refreshToken;
    this._tokenExpiry = typeof (config && config.tokenExpiry) === "number" ? config.tokenExpiry : null;
    this._user = null;
  }

  get tokens() {
    return {
      accessToken: this._accessToken,
      refreshToken: this._refreshToken,
    };
  }

  _isAccessTokenExpired() {
    if (!this._accessToken) return true;
    if (this._tokenExpiry == null) return false;
    return Date.now() >= this._tokenExpiry - EXPIRY_BUFFER_MS;
  }

  async ensureAccessToken() {
    if (this._isAccessTokenExpired()) {
      await this.refreshAccessToken();
    }
    return this._accessToken;
  }

  async refreshAccessToken() {
    if (!this._refreshToken) {
      throw new Error("Missing Daze refresh token. Enter a refresh token in the plugin settings.");
    }
    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      grant_type: "refresh_token",
      refresh_token: this._refreshToken,
    });
    const res = await fetch(`${COGNITO_BASE_URL}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = payload && (payload.error_description || payload.error || payload.message)
        ? `: ${truncate(payload.error_description || payload.error || payload.message)}`
        : "";
      throw new Error(`Daze token refresh failed (HTTP ${res.status})${detail}`);
    }
    if (!payload || !payload.access_token) {
      throw new Error("Daze token refresh returned no access token.");
    }
    this._accessToken = payload.access_token;
    const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 3600;
    this._tokenExpiry = Date.now() + expiresIn * 1000;
    if (payload.refresh_token) this._refreshToken = payload.refresh_token;
    saveCachedTokens(this._seed, this._refreshToken, this._accessToken);
    return this._accessToken;
  }

  async getUserInfo() {
    if (this._user) return this._user;
    await this.ensureAccessToken();
    let { status, body } = await this._fetchUser(this._accessToken);
    if (status !== 200) {
      // Token may be stale even if expiry unknown; try one refresh+retry.
      await this.refreshAccessToken();
      ({ status, body } = await this._fetchUser(this._accessToken));
    }
    if (status !== 200) {
      const type = body && (body.__type || body.error) ? ` (${body.__type || body.error})` : "";
      throw new Error(`Daze sign-in check failed (HTTP ${status})${type}`);
    }
    this._user = flattenAttributes(body);
    return this._user;
  }

  async _fetchUser(accessToken) {
    try {
      const res = await fetch(COGNITO_IDP_URL, {
        method: "POST",
        headers: {
          "Content-Type": GET_USER_CONTENT_TYPE,
          "X-Amz-Target": GET_USER_TARGET,
        },
        body: JSON.stringify({ AccessToken: accessToken }),
        signal: AbortSignal.timeout(15000),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) return { status: res.status, body: body && typeof body === "object" ? body : {} };

      // Fallback for tokens that GetUser rejects but hosted UI userInfo accepts.
      try {
        const infoRes = await fetch(`${COGNITO_BASE_URL}/oauth2/userInfo`, {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(15000),
        });
        const info = await infoRes.json().catch(() => ({}));
        if (infoRes.ok && info && typeof info === "object") {
          return {
            status: 200,
            body: {
              Username: info.username || info.sub || "",
              UserAttributes: Object.keys(info)
                .filter((k) => typeof info[k] === "string")
                .map((k) => ({ Name: k, Value: info[k] })),
            },
          };
        }
      } catch (_) {
        // ignore fallback failure; return original
      }
      return { status: res.status, body: body && typeof body === "object" ? body : {} };
    } catch (err) {
      throw new Error(`Network error checking Daze account: ${err.message}`);
    }
  }

  async request(method, path, { json, retryOnAuth = true, baseUrl = API_BASE_URL } = {}) {
    await this.ensureAccessToken();
    const url = `${baseUrl}${path}`;
    const headers = { Authorization: `Bearer ${this._accessToken}` };
    const init = { method, headers, signal: AbortSignal.timeout(20000) };
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(json);
    }
    let res;
    try {
      res = await fetch(url, init);
    } catch (err) {
      throw new Error(`Network error calling Daze API: ${err.message}`);
    }
    if (res.status === 401 && retryOnAuth) {
      this._accessToken = "";
      await this.refreshAccessToken();
      return this.request(method, path, { json, retryOnAuth: false, baseUrl });
    }
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = payload && payload.message ? `: ${truncate(payload.message)}` : "";
      const err = new Error(`Daze API ${method} ${path} failed (HTTP ${res.status})${detail}`);
      err.status = res.status;
      err.payload = payload;
      throw err;
    }
    return payload && payload.data !== undefined ? payload.data : payload;
  }

  async getNetworks(email) {
    const data = await this.request("GET", `/users/${encodeURIComponent(email)}/networks?includeStats=true`);
    return Array.isArray(data) ? data : [];
  }

  async getEvses(networkUid) {
    const data = await this.request("GET", `/networks/${encodeURIComponent(networkUid)}/evses?includeEcoInfo=true`);
    return Array.isArray(data) ? data : [];
  }

  async getRemoteInfo(serial) {
    const data = await this.request(
      "GET",
      `/sockets/${encodeURIComponent(serial)}/remoteInfo?includeEcoInfo=true&includeNextSchedule=true`
    );
    return data && typeof data === "object" ? data : {};
  }

  async getEvseRecord(networkUid, serial) {
    const evses = await this.getEvses(networkUid);
    return evses.find((e) => e && e.serialNumber === serial) || null;
  }

  async getRechargeSessions(networkUid, limit, includeTelemetries = false) {
    const end = new Date().toISOString();
    const path = `/networks/${encodeURIComponent(networkUid)}/rechargeSessions?chargesEndDate=${encodeURIComponent(end)}&page=0&pageSize=${Number(limit) || 10}&includeTelemetries=${includeTelemetries ? "true" : "false"}`;
    const data = await this.request("GET", path, { baseUrl: API_V4_BASE_URL });
    return data && Array.isArray(data.items) ? data.items : [];
  }

  async setMaxChargingCurrent(serial, currentMa) {
    return this.request("POST", `/evses/${encodeURIComponent(serial)}/configurations/maxExternalChargingCurrent`, {
      json: { evseSerialNumber: serial, maxExternalChargingCurrentInMilliAmps: Math.trunc(currentMa) },
    });
  }

  async startCharge(serial, sessionId) {
    const payload = { evseSerialNumber: serial };
    const sid = sessionId != null ? sessionId : await this._currentSessionId(serial);
    if (sid != null) payload.sessionId = sid;
    return this.request("POST", `/sockets/${encodeURIComponent(serial)}/commands/playcharge`, { json: payload });
  }

  async pauseCharge(serial, sessionId) {
    const payload = { evseSerialNumber: serial };
    const sid = sessionId != null ? sessionId : await this._currentSessionId(serial);
    if (sid != null) payload.sessionId = sid;
    return this.request("POST", `/sockets/${encodeURIComponent(serial)}/commands/pausecharge`, { json: payload });
  }

  async stopCharge(serial, sessionId) {
    const payload = { evseSerialNumber: serial };
    const sid = sessionId != null ? sessionId : await this._currentSessionId(serial);
    if (sid != null) payload.sessionId = sid;
    return this.request("POST", `/sockets/${encodeURIComponent(serial)}/commands/stopcharge`, { json: payload });
  }

  async _currentSessionId(serial) {
    try {
      const info = await this.getRemoteInfo(serial);
      const session = info && info.chargeSession;
      const id = session && session.sessionId;
      return typeof id === "number" ? id : null;
    } catch (_) {
      return null;
    }
  }

  async discoverChargers() {
    const user = await this.getUserInfo();
    const email = user.email || user.username || user.sub;
    if (!email) throw new Error("Could not determine the Daze account email from the stored tokens.");
    const networks = await this.getNetworks(email);
    const chargers = [];
    for (const network of networks) {
      if (!network || !network.uid) continue;
      let evses = [];
      try {
        evses = await this.getEvses(network.uid);
      } catch (err) {
        this._log("warn", `[Daze] Could not list chargers for network ${network.uid}: ${err.message}`);
        continue;
      }
      for (const evse of evses) {
        if (!evse || !evse.serialNumber) continue;
        chargers.push({
          networkUid: network.uid,
          networkName: network.name || null,
          serialNumber: evse.serialNumber,
          name: evse.name || evse.evseName || evse.serialNumber,
          evse,
        });
      }
    }
    return chargers;
  }
}

module.exports = {
  DazeApi,
};
