# Anypoint MQ Shovel Tool — Chrome Extension

A Chrome Extension (Manifest V3) that injects a **DLQ Shovel** UI directly into
the MuleSoft Anypoint Platform web app, allowing Integration Developers and
Ops/Support teams to safely move messages from Dead Letter Queues back to their
source queues — without leaving the browser.

---

## Features

- 🪣 **One-click shovelling** — Shovel All Messages mode for Ops teams
- 🔍 **Message inspector** — Preview DLQ payloads before moving (Admin/Dev mode)
- 🔒 **RBAC enforced** — Shovel button is only shown to users with the correct Anypoint MQ roles
- ✅ **Zero message loss** — NACK-on-failure guarantees messages are never dropped
- ⚙️ **FIFO-aware** — Automatically detects FIFO queues and enforces sequential processing
- 🧪 **Dry run mode** — Simulate a shovel without actually moving messages
- 📊 **Live progress** — Real-time progress bar and per-message error reporting

---

## Project Structure

```
anypoint-mq-shovel/
├── manifest.json       ← MV3 manifest
├── background.js       ← Service worker — all Anypoint MQ API calls
├── content.js          ← Injected into Anypoint Platform — orchestration + UI
├── rbac.js             ← Role-check helper with 5-min session cache
├── shovel-ui.css       ← Styles for the injected Shovel button
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── README.md
```

> **Note:** The Shadow DOM panel UI (HTML + styles) is rendered inline in
> `content.js` rather than as a separate `shovel-ui.js` file. This avoids
> `web_accessible_resources` CSP issues with dynamically loaded scripts.

---

## Installation (Developer Mode)

1. Clone or download this repository.
2. Add icon image files to the `icons/` directory (16×16, 48×48, 128×128 PNG).
3. Open Chrome and navigate to `chrome://extensions/`.
4. Enable **Developer mode** (toggle top-right).
5. Click **Load unpacked** and select the `anypoint-mq-shovel/` directory.
6. The extension will be loaded. Navigate to [Anypoint Platform](https://anypoint.mulesoft.com).

---

## Usage

1. Log in to Anypoint Platform as a user with **Anypoint MQ Admin** or both
   **Anypoint MQ Subscriber + Publisher** roles on the target environment.
2. Navigate to **Runtime Manager → Anypoint MQ → Destinations**.
3. Any queue configured as a DLQ will display a **🪣 Shovel** button in its row.
4. Click **Shovel** to open the side panel:
   - The **target queue** is auto-detected from the DLQ configuration.
   - **Ops users**: click **Shovel All Messages** to move everything in one step.
   - **Dev/Admin users**: set a message limit, inspect payloads, or enable Dry Run.
5. Watch the live progress bar and review the result summary.

---

## Required Anypoint MQ Roles

| Action | Required Roles |
|---|---|
| See the Shovel button | Anypoint MQ Subscriber **+** Anypoint MQ Publisher |
| Use message inspector + limits | Anypoint MQ Admin |
| Shovel operation | Anypoint MQ Subscriber **+** Anypoint MQ Publisher |

Users without these roles will see **no UI changes** — the extension is silent.

---

## API Endpoints Used

| Purpose | Endpoint |
|---|---|
| Role check | `GET https://anypoint.mulesoft.com/accounts/api/me` |
| List queues | `GET https://anypoint.mulesoft.com/mq/admin/api/v1/organizations/{orgId}/environments/{envId}/regions/{regionId}/destinations` |
| Message count | `GET https://anypoint.mulesoft.com/mq/stats/api/v1/.../queues?destinationIds={id}` |
| Consume from DLQ | `GET https://mq-{region}.anypoint.mulesoft.com/.../destinations/{dlqId}/messages` |
| Publish to queue | `POST https://mq-{region}.anypoint.mulesoft.com/.../destinations/{queueId}/messages` |
| ACK / NACK | `DELETE https://mq-{region}.anypoint.mulesoft.com/.../destinations/{dlqId}/messages/{msgId}` |

---

## Safety Guarantees

- **NACK-on-failure**: If a message fails to publish to the target queue, it is
  immediately NACKed back to the DLQ. It will reappear after the lock TTL expires.
- **FIFO safety**: FIFO queues are processed one message at a time to preserve ordering.
- **No remote scripts**: All JS is bundled locally. Only `fetch()` calls to
  `anypoint.mulesoft.com` are made, fully compliant with the platform's CSP.
- **Token refresh**: 401 responses trigger a token re-extraction from `localStorage`
  rather than crashing the operation.

---

## Development Notes

- The extension uses **ES modules** in the background service worker (`"type": "module"`).
- The panel UI is rendered via **Shadow DOM** to fully isolate styles from Angular.
- DOM row matching uses `data-*` attributes, `aria-label`, and visible text content —
  never generated Angular CSS class names — for resilience across platform updates.
- RBAC results are cached in `chrome.storage.session` for 5 minutes.
