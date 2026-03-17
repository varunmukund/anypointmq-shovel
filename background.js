/**
 * background.js — MV3 Service Worker
 * All Anypoint MQ API calls are made here to avoid CORS issues in content scripts.
 *
 * Message types handled:
 *   CHECK_ROLES      → RBAC check via /accounts/api/me
 *   GET_QUEUES       → Admin API: list all destinations in env
 *   GET_MESSAGE_COUNT → Stats API: queue depth for a single queue
 *   SHOVEL_BATCH     → Broker API: consume → publish → ACK/NACK loop
 *   REFRESH_TOKEN    → Signals content script that the token has expired
 */

import { checkMQShovelPermissions } from './rbac.js';

const BATCH_DELAY_MS = 200; // Respect Anypoint MQ API rate limits

// ─── Message Router ────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Keep the message channel open for async responses
  handleMessage(message, sender)
    .then(sendResponse)
    .catch(err => sendResponse({ error: err.message }));
  return true; // Required for async sendResponse in MV3
});

async function handleMessage(message, sender) {
  const { type } = message;

  switch (type) {
    case 'CHECK_ROLES':
      return handleCheckRoles(message);
    case 'GET_QUEUES':
      return handleGetQueues(message);
    case 'GET_MESSAGE_COUNT':
      return handleGetMessageCount(message);
    case 'SHOVEL_BATCH':
      return handleShovelBatch(message, sender.tab?.id);
    default:
      throw new Error(`Unknown message type: ${type}`);
  }
}

// ─── CHECK_ROLES ───────────────────────────────────────────────────────────────

async function handleCheckRoles({ token, orgId, envId }) {
  return checkMQShovelPermissions(token, orgId, envId);
}

// ─── GET_QUEUES ────────────────────────────────────────────────────────────────

async function handleGetQueues({ token, orgId, envId, regionId }) {
  // Fetch all destinations (queues + exchanges) for the environment
  const url = `https://anypoint.mulesoft.com/mq/admin/api/v1/organizations/${orgId}/environments/${envId}/regions/${regionId}/destinations`;
  const data = await apiFetch(url, token);
  return { queues: data };
}

// ─── GET_MESSAGE_COUNT ─────────────────────────────────────────────────────────

async function handleGetMessageCount({ token, orgId, envId, regionId, queueId }) {
  const url = `https://anypoint.mulesoft.com/mq/stats/api/v1/organizations/${orgId}/environments/${envId}/regions/${regionId}/queues?destinationIds=${encodeURIComponent(queueId)}`;
  const data = await apiFetch(url, token);

  // Stats API returns an array; find the entry matching our queue
  const stats = Array.isArray(data) ? data.find(q => q.destinationId === queueId) : data;
  return {
    messages:          stats?.messages          ?? 0,
    inflightMessages:  stats?.inflightMessages  ?? 0
  };
}

// ─── SHOVEL_BATCH ──────────────────────────────────────────────────────────────

async function handleShovelBatch({ token, orgId, envId, regionId, dlqId, targetQueueId, totalToShovel, isFifo, dryRun }, tabId) {
  const brokerBase = `https://mq-${regionId}.anypoint.mulesoft.com/api/v1/organizations/${orgId}/environments/${envId}/destinations`;
  const batchSize  = isFifo ? 1 : 10;

  let totalShovelled = 0;
  let totalFailed    = 0;
  const errors       = [];

  while (totalShovelled + totalFailed < totalToShovel) {
    const remaining = totalToShovel - totalShovelled - totalFailed;
    const fetchSize = Math.min(batchSize, remaining);

    // 1. Consume messages from DLQ
    const consumeUrl = `${brokerBase}/${dlqId}/messages?batchSize=${fetchSize}&poolingTime=2000`;
    let messages;
    try {
      messages = await apiFetch(consumeUrl, token);
    } catch (err) {
      if (err.message === 'TOKEN_EXPIRED') throw err;
      // Transient error — stop this run, report what we have
      break;
    }

    if (!messages || messages.length === 0) break; // DLQ drained

    // 2. Process each message: publish → ACK or NACK
    for (const msg of messages) {
      const { messageId, lockId, body, properties = {}, headers = {} } = msg;

      if (dryRun) {
        // Dry run: do not ACK — just count as "would be moved"
        totalShovelled++;
        continue;
      }

      let published = false;
      try {
        // Publish to target queue, preserving original payload + metadata
        const publishUrl = `${brokerBase}/${targetQueueId}/messages`;
        await apiFetch(publishUrl, token, 'POST', {
          messages: [{
            messageId,
            body,
            properties,
            headers
          }]
        });
        published = true;
      } catch (publishErr) {
        if (publishErr.message === 'TOKEN_EXPIRED') throw publishErr;
        errors.push({ messageId, reason: publishErr.message });
        totalFailed++;
      }

      // 3. ACK on success, NACK on failure — never lose a message
      const ackNackUrl = `${brokerBase}/${dlqId}/messages/${messageId}`;
      try {
        await apiFetch(ackNackUrl, token, 'DELETE', {
          lockId,
          status: published ? 'ACK' : 'NACK'
        });
        if (published) totalShovelled++;
      } catch (ackErr) {
        // ACK/NACK failure — message will re-appear after lock TTL; log but don't crash
        errors.push({ messageId, reason: `ACK/NACK failed: ${ackErr.message}` });
        if (published) totalFailed++; // We published but couldn't ACK — worst case duplicate
      }
    }

    // 4. Send live progress update to the content script
    if (tabId) {
      chrome.tabs.sendMessage(tabId, {
        type:            'SHOVEL_PROGRESS',
        totalShovelled,
        totalFailed,
        totalToShovel,
        errors
      }).catch(() => {}); // Tab may have been closed — non-fatal
    }

    // 5. Throttle between batches
    await sleep(BATCH_DELAY_MS);
  }

  return { totalShovelled, totalFailed, errors, done: true };
}

// ─── Shared API fetch helper ───────────────────────────────────────────────────

async function apiFetch(url, token, method = 'GET', body = null) {
  const options = {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'application/json'
    }
  };
  if (body) options.body = JSON.stringify(body);

  const response = await fetch(url, options);

  if (response.status === 401) throw new Error('TOKEN_EXPIRED');
  if (!response.ok) {
    const text = await response.text().catch(() => response.statusText);
    throw new Error(`API error ${response.status}: ${text}`);
  }

  // 204 No Content — return empty
  if (response.status === 204) return null;

  return response.json();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
