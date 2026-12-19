# doimus-daze

Doimus plugin for **Daze** EV chargers (Dazebox / Daze wallboxes) using the unofficial Daze cloud/web API.

This plugin talks to the same cloud service used by the [Daze web portal](https://webportal.dazeservice.com) to discover chargers and read/control their state. It is an unofficial integration (not provided by Daze).

## Why cloud (not OCPP/Modbus)?

On many Daze installations, direct OCPP or Modbus integration with third-party systems is unreliable or unavailable. The cloud API is currently the most practical way to monitor and control supported Daze chargers from home automation.

## Setup

1. Install the plugin in Doimus and open its settings.
2. Tap **Sign in with Daze** and sign in to your Daze account in the in-app browser (email/password or Sign in with Apple/Google — the same way you sign in on the web portal). After you sign in, your access is captured automatically.
3. Save the settings (and optionally test the connection). The plugin discovers chargers on your account and registers them as devices.

For long-lived access the sign-in captures a **refresh token** (keeps you signed in). If only an access token is available, read-only access works until it expires (about 1 hour) and you’ll need to sign in again.

### Manual token setup (fallback)

If you prefer, you can paste tokens from the Daze web portal instead of using in-app sign-in:

1. Sign in at [webportal.dazeservice.com](https://webportal.dazeservice.com).
2. Open browser developer tools → **Application/Storage → Local Storage → https://webportal.dazeservice.com**.
3. Find the key ending in `.LastAuthUser` (its value is your account username/email).
4. Copy:
   - `CognitoIdentityServiceProvider.4m0rp7oqarbrc3hn67ivvonba8.<username>.refreshToken` → **Refresh token** (recommended)
   - `CognitoIdentityServiceProvider.4m0rp7oqarbrc3hn67ivvonba8.<username>.accessToken` → **Access token** (optional)

Treat both as passwords.

## Config

| Field | Required | Description |
|---|---|---|
| Sign in with Daze | — | In-app sign-in that captures tokens automatically (recommended). |
| Refresh token | recommended | Long-lived Cognito refresh token (auto-filled by sign-in; can be pasted manually). |
| Access token | optional | Current access token (auto-filled by sign-in; expires ~1h without a refresh token). |
| Poll interval | no | State polling interval in seconds (default 30, min 10, max 600). |
| Max charging power | no | Upper limit in kW offered by the app (default 7.4). Set it to your Daze power-meter limit (e.g. 5 kW); requests above it are capped. |

At least one of Refresh token or Access token must be present.

## Devices

Each discovered charger is registered as a **car_charger** device (shown with a car icon in the app):

| Capability / state | Description |
|---|---|
| `on` (toggle) | **Charging** switch: on starts/resumes charging, off pauses it (the session stays resumable). |
| `stop` (button) | End the current charge session. Shown in the app only while a session is live (charging/paused/waiting for the car). |
| `pause` / `resume` / `stop` (commands) | Also accepted as automation commands; not shown as separate buttons in the app. |
| `max_power_kw` (stepper) | Maximum charging power in kW (converted to Daze's current-limit API; capped by the configured maximum). |
| `max_current` | Reported current limit (A), read-only. |
| `grid_current` / `grid_max_power_kw` | House grid current (A) and the meter's configured maximum (kW), when reported. |
| `board_temperature` / `case_temperature` | Charger board and case temperature (°C), when reported. |
| `software_version` / `firmware_version` | Charger software and firmware versions. |
| `warranty_expires` | Warranty expiration date. |
| `online` | Charger reachable according to cloud state. |
| `power` | Instant charging power (W), when reported. |
| `outlet_in_use` | True while charging/waiting for the EV. |
| `connector_status` | Status (e.g. charging, waiting_for_ev, paused, idle, error, offline). |
| `session_energy_wh` | Delivered energy for the current session (Wh), when reported. |
| `current` / `voltage` | Line current (A) and voltage (V), when reported. |

## Notes and limitations

- **Unofficial/cloud-dependent:** uses Daze's private web API; behavior may change without notice and requires internet access.
- **Commands are best-effort:** the Daze cloud relay to the charger can be slow or intermittently fail; if a command does not take effect, try again after a short wait.
- **Session required for start/stop:** resume/stop targets the current charge session; if no session is available the charger may reject the command.
- **Power and meter limits:** the kW stepper sets Daze's external current limit (using the reported line voltage), capped by Max charging power and by the installation limit. Your Daze power-meter limit is a separate, lower cap enforced by the charger, so raising the app value cannot charge faster than the meter allows.
- **Cloud limits:** the cloud may refuse a requested limit outside what the charger/installation accepts at that moment.
- **Token expiry/rotation:** without a refresh token the access token expires in ~1 hour; if Daze rotates tokens you may need to sign in again.
- **Multi-charger accounts:** all chargers found on the account's networks are registered.

## Tests

```bash
npm test
```

## License

MIT — see [LICENSE.md](./LICENSE.md).
