/**
 * content.js — Page Observer & Orchestrator
 * Injected into every Anypoint Platform page.
 * Watches for navigation to the MQ Destinations view, then:
 *   1. Extracts the session token
 *   2. Checks the user's MQ roles
 *   3. Identifies DLQ rows in the table
 *   4. Injects a 🪣 Shovel button into each DLQ row
 */

(function () {
  'use strict';

  // ─── State ─────────────────────────────────────────────────────────────────

  let currentToken   = null;
  let currentOrgId   = null;
  let currentEnvId   = null;
  let currentRegion  = null;
  let userPermissions = null;
  let knownQueues    = [];
  let injectionDebounce = null;

  // ─── Token + Context Extraction ────────────────────────────────────────────

  function extractSessionContext() {
    // Try multiple known localStorage key patterns
    const tokenKeys = [
      'access_token',
      'mulesoft.anypoint.access_token',
      'anypoint.access_token'
    ];
    for (const key of tokenKeys) {
      const val = localStorage.getItem(key);
      if (val) { currentToken = val.replace(/^"(.+)"$/, '$1'); break; }
    }

    // Also check sessionStorage
    if (!currentToken) {
      for (const key of tokenKeys) {
        const val = sessionStorage.getItem(key);
        if (val) { currentToken = val.replace(/^"(.+)"$/, '$1'); break; }
      }
    }

    // Parse org + env from URL
    // Pattern: /accounts/{orgId}/environments/{envId}/...
    //      or: /{orgId}/...environments/{envId}/...
    const url = window.location.href;
    const orgMatch = url.match(/\/organizations\/([a-f0-9-]{36})/i)
                  || url.match(/anypoint\.mulesoft\.com\/([a-f0-9-]{36})/i);
    const envMatch = url.match(/\/environments\/([a-f0-9-]{36})/i);

    if (orgMatch) currentOrgId = orgMatch[1];
    if (envMatch) currentEnvId = envMatch[1];

    return !!(currentToken && currentOrgId && currentEnvId);
  }

  // ─── SPA Navigation Detection ───────────────────────────────────────────────

  let lastUrl = location.href;

  const navObserver = new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      onNavigationChange();
    }
  });

  navObserver.observe(document.body, { childList: true, subtree: true });

  // Also fire on initial load
  onNavigationChange();

  function onNavigationChange() {
    const url = location.href;
    if (url.includes('/mq/') && (url.includes('/destinations') || url.includes('/queues'))) {
      // Debounce — Angular may still be rendering
      clearTimeout(injectionDebounce);
      injectionDebounce = setTimeout(tryInjectShovelButtons, 1500);
    }
  }

  // ─── Main Injection Flow ────────────────────────────────────────────────────

  async function tryInjectShovelButtons() {
    // Re-extract context on each navigation (token may have refreshed)
    if (!extractSessionContext()) return; // Silent abort — not on a usable page

    // 1. Check RBAC
    try {
      userPermissions = await sendToBackground({
        type: 'CHECK_ROLES',
        token: currentToken,
        orgId: currentOrgId,
        envId: currentEnvId
      });
    } catch (err) {
      if (err.message === 'TOKEN_EXPIRED') { handleTokenExpired(); return; }
      return; // Silent abort
    }

    if (!userPermissions.canSubscribe || !userPermissions.canPublish) return; // Silently do nothing

    // 2. Detect region from URL or default
    currentRegion = detectRegion();

    // 3. Fetch queue list
    try {
      const result = await sendToBackground({
        type: 'GET_QUEUES',
        token: currentToken,
        orgId: currentOrgId,
        envId: currentEnvId,
        regionId: currentRegion
      });
      knownQueues = result.queues || [];
    } catch (err) {
      if (err.message === 'TOKEN_EXPIRED') { handleTokenExpired(); return; }
      return;
    }

    // 4. Identify DLQs
    const dlqIds = identifyDLQs(knownQueues);
    if (dlqIds.size === 0) return;

    // 5. Inject buttons into matching table rows
    injectButtonsIntoRows(dlqIds);

    // 6. Watch for table re-renders (Angular may re-render rows on filter/sort)
    watchForTableChanges(dlqIds);
  }

  // ─── DLQ Detection ─────────────────────────────────────────────────────────

  function identifyDLQs(queues) {
    const dlqIds = new Set();
    for (const q of queues) {
      if (q.deadLetterQueueId) {
        dlqIds.add(q.deadLetterQueueId);
      }
    }
    return dlqIds;
  }

  function getSourceQueueForDLQ(dlqId) {
    return knownQueues.find(q => q.deadLetterQueueId === dlqId) || null;
  }

  // ─── DOM Injection ──────────────────────────────────────────────────────────

  function injectButtonsIntoRows(dlqIds) {
    // Anypoint MQ Destinations table rows
    // We match using aria-label, data attributes, or visible queue name text
    // — never generated CSS class names
    const rows = document.querySelectorAll('tr, [role="row"]');

    for (const row of rows) {
      // Skip rows that already have a shovel button
      if (row.querySelector('.amq-shovel-btn-host')) continue;

      const queueName = extractQueueNameFromRow(row);
      if (!queueName) continue;

      // Find matching DLQ
      const matchedDLQ = knownQueues.find(q =>
        dlqIds.has(q.queueId) &&
        (q.queueId === queueName || q.queueId.toLowerCase() === queueName.toLowerCase())
      );

      if (!matchedDLQ) continue;

      injectShovelButton(row, matchedDLQ, getSourceQueueForDLQ(matchedDLQ.queueId));
    }
  }

  function extractQueueNameFromRow(row) {
    // Try data attributes first
    const dataId = row.getAttribute('data-queue-id') || row.getAttribute('data-destination-id');
    if (dataId) return dataId;

    // Fall back to aria-label
    const ariaLabel = row.getAttribute('aria-label');
    if (ariaLabel) return ariaLabel.trim();

    // Fall back to first meaningful text cell
    const cells = row.querySelectorAll('td, [role="cell"]');
    for (const cell of cells) {
      const text = cell.textContent?.trim();
      if (text && text.length > 0 && !text.includes(' ')) return text; // queue names have no spaces
    }

    return null;
  }

  function injectShovelButton(row, dlqQueue, sourceQueue) {
    // Find the actions cell (usually the last td)
    const cells = row.querySelectorAll('td, [role="cell"]');
    const actionsCell = cells[cells.length - 1];
    if (!actionsCell) return;

    // Create a non-Shadow wrapper just for positioning
    const host = document.createElement('span');
    host.className = 'amq-shovel-btn-host';
    host.style.cssText = 'display:inline-flex;align-items:center;margin-left:8px;';

    const btn = document.createElement('button');
    btn.className = 'amq-shovel-btn';
    btn.textContent = '🪣 Shovel';
    btn.title = `Shovel messages from DLQ: ${dlqQueue.queueId}`;
    btn.setAttribute('aria-label', `Shovel Dead Letter Queue ${dlqQueue.queueId}`);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openShovelPanel(dlqQueue, sourceQueue);
    });

    host.appendChild(btn);
    actionsCell.appendChild(host);
  }

  // ─── Table Change Watcher ───────────────────────────────────────────────────

  let tableObserver = null;

  function watchForTableChanges(dlqIds) {
    if (tableObserver) { tableObserver.disconnect(); }

    const table = document.querySelector('table, [role="grid"]');
    if (!table) return;

    tableObserver = new MutationObserver(() => {
      clearTimeout(injectionDebounce);
      injectionDebounce = setTimeout(() => injectButtonsIntoRows(dlqIds), 400);
    });

    tableObserver.observe(table, { childList: true, subtree: true });
  }

  // ─── Shovel Panel ───────────────────────────────────────────────────────────

  let activePanelEl = null;

  function openShovelPanel(dlqQueue, sourceQueue) {
    // Remove any existing panel
    if (activePanelEl) activePanelEl.remove();

    // Create a host element that uses Shadow DOM for style isolation
    const host = document.createElement('div');
    host.id = 'amq-shovel-panel-host';
    document.body.appendChild(host);
    activePanelEl = host;

    const shadow = host.attachShadow({ mode: 'open' });

    // Inject scoped styles + panel HTML
    shadow.innerHTML = getPanelHTML(dlqQueue, sourceQueue, userPermissions);

    // Wire up panel interactions
    wirePanelEvents(shadow, dlqQueue, sourceQueue);

    // Fetch initial message count
    refreshMessageCount(shadow, dlqQueue);
  }

  function getPanelHTML(dlqQueue, sourceQueue, perms) {
    const isAdmin = perms.isAdmin;
    const queueOptions = knownQueues
      .filter(q => q.type === 'queue')
      .map(q => `<option value="${q.queueId}" ${q.queueId === sourceQueue?.queueId ? 'selected' : ''}>${q.queueId}</option>`)
      .join('');

    return `
      <style>
        :host { all: initial; font-family: 'Source Sans Pro', system-ui, sans-serif; }
        .panel {
          position: fixed; top: 0; right: 0; width: 420px; height: 100vh;
          background: #1f2532; color: #fff; z-index: 999999;
          display: flex; flex-direction: column;
          box-shadow: -4px 0 24px rgba(0,0,0,0.5);
          border-left: 2px solid #00A1DF;
          overflow: hidden;
        }
        .header {
          background: #2a3347; padding: 16px 20px;
          display: flex; align-items: center; justify-content: space-between;
          border-bottom: 1px solid #3d4f6e; flex-shrink: 0;
        }
        .header-left { display: flex; flex-direction: column; gap: 4px; }
        .header-title { font-size: 16px; font-weight: 600; color: #fff; }
        .header-sub { font-size: 12px; color: #a0aec0; }
        .badge {
          display: inline-flex; align-items: center; gap: 4px;
          background: #00A1DF22; border: 1px solid #00A1DF;
          color: #00A1DF; font-size: 11px; font-weight: 600;
          padding: 2px 8px; border-radius: 12px;
        }
        .badge.loading { color: #a0aec0; border-color: #a0aec0; background: transparent; }
        .close-btn {
          background: none; border: none; color: #a0aec0; font-size: 20px;
          cursor: pointer; padding: 4px 8px; border-radius: 4px;
          line-height: 1;
        }
        .close-btn:hover { background: #3d4f6e; color: #fff; }
        .body { padding: 20px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 16px; }
        .field-label { font-size: 12px; color: #a0aec0; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px; }
        select, input[type="number"] {
          width: 100%; padding: 8px 10px; border-radius: 4px;
          background: #2a3347; border: 1px solid #3d4f6e;
          color: #fff; font-size: 14px; box-sizing: border-box;
        }
        select:focus, input[type="number"]:focus {
          outline: none; border-color: #00A1DF;
        }
        .checkbox-row {
          display: flex; align-items: center; gap: 8px;
          font-size: 14px; color: #a0aec0; cursor: pointer;
        }
        .checkbox-row input { width: auto; cursor: pointer; }
        .inspector-section {
          background: #2a3347; border: 1px solid #3d4f6e;
          border-radius: 4px; padding: 12px; font-size: 12px;
          max-height: 200px; overflow-y: auto; display: none;
        }
        .inspector-section.visible { display: block; }
        .message-preview {
          background: #1f2532; border-radius: 4px; padding: 8px;
          margin-bottom: 8px; font-family: monospace; font-size: 11px;
          color: #a0aec0; white-space: pre-wrap; word-break: break-all;
          border-left: 3px solid #00A1DF;
        }
        .btn-primary {
          width: 100%; padding: 10px 16px; border-radius: 4px;
          background: #00A1DF; border: none; color: #fff;
          font-size: 14px; font-weight: 600; cursor: pointer;
          transition: background 0.15s;
        }
        .btn-primary:hover { background: #0091c7; }
        .btn-primary:disabled { background: #3d4f6e; color: #a0aec0; cursor: not-allowed; }
        .progress-section { display: none; flex-direction: column; gap: 10px; }
        .progress-section.visible { display: flex; }
        .progress-bar-track {
          height: 6px; background: #3d4f6e; border-radius: 3px; overflow: hidden;
        }
        .progress-bar-fill {
          height: 100%; background: #00A1DF; border-radius: 3px;
          transition: width 0.3s ease; width: 0%;
        }
        .progress-label { font-size: 13px; color: #a0aec0; }
        .error-list { max-height: 120px; overflow-y: auto; }
        .error-item {
          font-size: 11px; color: #e53e3e; padding: 4px 0;
          border-bottom: 1px solid #3d4f6e22; font-family: monospace;
        }
        .result-banner {
          display: none; padding: 12px; border-radius: 4px;
          font-size: 13px; font-weight: 600;
        }
        .result-banner.success { background: #38a16922; border: 1px solid #38a169; color: #38a169; display: block; }
        .result-banner.warning { background: #e53e3e22; border: 1px solid #e53e3e; color: #e53e3e; display: block; }
        .dry-run-notice {
          background: #f6ad5522; border: 1px solid #f6ad55;
          color: #f6ad55; font-size: 12px; padding: 8px 10px;
          border-radius: 4px; display: none;
        }
        .dry-run-notice.visible { display: block; }
        .divider { border: none; border-top: 1px solid #3d4f6e; margin: 0; }
      </style>

      <div class="panel" role="dialog" aria-label="Shovel DLQ Panel">
        <div class="header">
          <div class="header-left">
            <span class="header-title">🪣 DLQ Shovel</span>
            <span class="header-sub">${escapeHtml(dlqQueue.queueId)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:12px;">
            <span class="badge loading" id="msg-count">Loading...</span>
            <button class="close-btn" id="close-btn" aria-label="Close panel">×</button>
          </div>
        </div>

        <div class="body">
          <!-- Target queue -->
          <div>
            <div class="field-label">Shovel to queue</div>
            <select id="target-queue">${queueOptions}</select>
          </div>

          <hr class="divider">

          <!-- Dev mode: message count + inspector -->
          ${isAdmin ? `
          <div>
            <div class="field-label">Number of messages to shovel</div>
            <input type="number" id="msg-limit" min="1" placeholder="Leave blank for all" />
          </div>
          <label class="checkbox-row">
            <input type="checkbox" id="inspect-toggle"> Inspect messages before shovelling
          </label>
          <div class="inspector-section" id="inspector-section">
            <div class="field-label">Message preview (up to 5)</div>
            <div id="inspector-content">Loading previews...</div>
          </div>
          ` : ''}

          <!-- Dry run (both modes) -->
          <label class="checkbox-row">
            <input type="checkbox" id="dry-run"> Dry run (preview only — no messages moved)
          </label>
          <div class="dry-run-notice" id="dry-run-notice">⚠️ Dry run mode: messages will be counted but not moved from the DLQ.</div>

          <hr class="divider">

          <!-- Action button -->
          <button class="btn-primary" id="shovel-btn">
            ${isAdmin ? 'Start Shovelling' : 'Shovel All Messages'}
          </button>

          <!-- Progress -->
          <div class="progress-section" id="progress-section">
            <div class="progress-bar-track">
              <div class="progress-bar-fill" id="progress-bar"></div>
            </div>
            <div class="progress-label" id="progress-label">Preparing...</div>
            <div class="error-list" id="error-list"></div>
          </div>

          <!-- Result -->
          <div class="result-banner" id="result-banner"></div>
        </div>
      </div>
    `;
  }

  function wirePanelEvents(shadow, dlqQueue, sourceQueue) {
    // Close button
    shadow.getElementById('close-btn').addEventListener('click', () => {
      activePanelEl?.remove();
      activePanelEl = null;
    });

    // Dry run toggle
    const dryRunCb = shadow.getElementById('dry-run');
    const dryRunNotice = shadow.getElementById('dry-run-notice');
    dryRunCb?.addEventListener('change', () => {
      dryRunNotice.classList.toggle('visible', dryRunCb.checked);
    });

    // Inspector toggle (admin only)
    const inspectToggle = shadow.getElementById('inspect-toggle');
    const inspectorSection = shadow.getElementById('inspector-section');
    if (inspectToggle) {
      inspectToggle.addEventListener('change', () => {
        inspectorSection.classList.toggle('visible', inspectToggle.checked);
        if (inspectToggle.checked) loadMessagePreviews(shadow, dlqQueue);
      });
    }

    // Shovel button
    shadow.getElementById('shovel-btn').addEventListener('click', () => {
      startShovel(shadow, dlqQueue, sourceQueue);
    });
  }

  async function refreshMessageCount(shadow, dlqQueue) {
    try {
      const result = await sendToBackground({
        type: 'GET_MESSAGE_COUNT',
        token: currentToken,
        orgId: currentOrgId,
        envId: currentEnvId,
        regionId: currentRegion,
        queueId: dlqQueue.queueId
      });
      const badge = shadow.getElementById('msg-count');
      if (badge) {
        badge.textContent = `${result.messages} msgs`;
        badge.classList.remove('loading');
      }
    } catch (_) {}
  }

  async function loadMessagePreviews(shadow, dlqQueue) {
    const container = shadow.getElementById('inspector-content');
    if (!container) return;
    container.textContent = 'Loading...';
    try {
      // Consume (peek) up to 5 messages — we NACK all of them so nothing is lost
      const result = await sendToBackground({
        type: 'SHOVEL_BATCH',
        token: currentToken,
        orgId: currentOrgId,
        envId: currentEnvId,
        regionId: currentRegion,
        dlqId: dlqQueue.queueId,
        targetQueueId: '__PREVIEW__', // Sentinel — background handles gracefully with dryRun
        totalToShovel: 5,
        isFifo: dlqQueue.fifo === true,
        dryRun: true
      });
      container.textContent = result.totalShovelled > 0
        ? `${result.totalShovelled} message(s) would be moved.`
        : 'No messages currently in DLQ.';
    } catch (_) {
      container.textContent = 'Unable to load previews.';
    }
  }

  async function startShovel(shadow, dlqQueue, sourceQueue) {
    const targetQueueId = shadow.getElementById('target-queue')?.value || sourceQueue?.queueId;
    if (!targetQueueId) return;

    const limitInput  = shadow.getElementById('msg-limit');
    const totalToShovel = limitInput?.value ? parseInt(limitInput.value, 10) : 999999;
    const dryRun        = shadow.getElementById('dry-run')?.checked ?? false;

    const btn = shadow.getElementById('shovel-btn');
    btn.disabled = true;
    btn.textContent = dryRun ? 'Simulating...' : 'Shovelling...';

    const progressSection = shadow.getElementById('progress-section');
    progressSection.classList.add('visible');
    shadow.getElementById('result-banner').className = 'result-banner';

    // Listen for progress updates from background
    const progressHandler = (msg) => {
      if (msg.type !== 'SHOVEL_PROGRESS') return;
      updateProgress(shadow, msg.totalShovelled, msg.totalFailed, msg.totalToShovel, msg.errors);
    };
    chrome.runtime.onMessage.addListener(progressHandler);

    try {
      const result = await sendToBackground({
        type: 'SHOVEL_BATCH',
        token: currentToken,
        orgId: currentOrgId,
        envId: currentEnvId,
        regionId: currentRegion,
        dlqId: dlqQueue.queueId,
        targetQueueId,
        totalToShovel,
        isFifo: dlqQueue.fifo === true,
        dryRun
      });

      showResult(shadow, result, dryRun);
      refreshMessageCount(shadow, dlqQueue);
    } catch (err) {
      if (err.message === 'TOKEN_EXPIRED') handleTokenExpired();
    } finally {
      chrome.runtime.onMessage.removeListener(progressHandler);
      btn.disabled = false;
      btn.textContent = dryRun ? 'Run Dry Run Again' : 'Shovel Again';
    }
  }

  function updateProgress(shadow, shovelled, failed, total, errors) {
    const pct = total > 0 ? Math.min(100, Math.round(((shovelled + failed) / total) * 100)) : 0;
    const bar   = shadow.getElementById('progress-bar');
    const label = shadow.getElementById('progress-label');
    const list  = shadow.getElementById('error-list');

    if (bar)   bar.style.width   = `${pct}%`;
    if (label) label.textContent = `${shovelled} of ${total} messages moved`;
    if (list && errors?.length) {
      list.innerHTML = errors.map(e =>
        `<div class="error-item">⚠ ${escapeHtml(e.messageId)}: ${escapeHtml(e.reason)}</div>`
      ).join('');
    }
  }

  function showResult(shadow, result, dryRun) {
    const banner = shadow.getElementById('result-banner');
    if (!banner) return;
    if (dryRun) {
      banner.className = 'result-banner success';
      banner.textContent = `✅ Dry run complete: ${result.totalShovelled} messages would be shovelled.`;
    } else if (result.totalFailed === 0) {
      banner.className = 'result-banner success';
      banner.textContent = `✅ ${result.totalShovelled} messages successfully shovelled.`;
    } else {
      banner.className = 'result-banner warning';
      banner.textContent = `⚠️ ${result.totalShovelled} shovelled, ${result.totalFailed} returned to DLQ (publish failed).`;
    }
  }

  // ─── Token Expiry Handler ───────────────────────────────────────────────────

  function handleTokenExpired() {
    // Re-extract token and retry once
    const refreshed = extractSessionContext();
    if (refreshed) {
      tryInjectShovelButtons();
    }
    // If still no token, user needs to log in again — we do nothing (silent)
  }

  // ─── Region Detection ───────────────────────────────────────────────────────

  function detectRegion() {
    const url = window.location.href;
    // URL may contain region like /us-east-1/ or /eu-central-1/
    const match = url.match(/\/(us-east-1|us-west-2|eu-central-1|eu-west-1|ap-southeast-1|ap-southeast-2|ap-northeast-1)/i);
    return match ? match[1] : 'us-east-1'; // Default to US East
  }

  // ─── Utility ────────────────────────────────────────────────────────────────

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function sendToBackground(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (response?.error) {
          reject(new Error(response.error));
        } else {
          resolve(response);
        }
      });
    });
  }

})();
