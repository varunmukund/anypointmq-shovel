/**
 * rbac.js — Anypoint MQ Role Check Helper
 * Checks whether the current user has the MQ permissions required to shovel messages.
 * Results are cached in chrome.storage.session for 5 minutes.
 */

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Anypoint MQ permission identifiers as they appear in the /accounts/api/me response
const MQ_SUBSCRIBER_ROLE = 'Anypoint MQ Subscriber';
const MQ_PUBLISHER_ROLE  = 'Anypoint MQ Publisher';
const MQ_ADMIN_ROLE      = 'Anypoint MQ Admin';

/**
 * Fetch the current user's profile and extract MQ-relevant roles
 * for the given org + environment.
 *
 * @param {string} token  - Anypoint Platform bearer token
 * @param {string} orgId  - Organisation ID parsed from the URL
 * @param {string} envId  - Environment ID parsed from the URL
 * @returns {Promise<{canSubscribe: boolean, canPublish: boolean, isAdmin: boolean}>}
 */
export async function checkMQShovelPermissions(token, orgId, envId) {
  const cacheKey = `rbac_${orgId}_${envId}`;

  // --- Try cache first ---
  try {
    const cached = await chrome.storage.session.get(cacheKey);
    if (cached[cacheKey]) {
      const { result, expiresAt } = cached[cacheKey];
      if (Date.now() < expiresAt) {
        return result;
      }
    }
  } catch (_) {
    // Storage unavailable — continue to live fetch
  }

  // --- Live fetch ---
  const response = await fetch('https://anypoint.mulesoft.com/accounts/api/me', {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    if (response.status === 401) throw new Error('TOKEN_EXPIRED');
    throw new Error(`Failed to fetch user profile: ${response.status}`);
  }

  const data = await response.json();

  // Anypoint returns memberOfOrganizations and roles at different nesting levels
  // depending on the SSO/identity provider setup. We normalise here.
  const allRoles = extractRoles(data, orgId, envId);

  const result = {
    canSubscribe: allRoles.includes(MQ_SUBSCRIBER_ROLE) || allRoles.includes(MQ_ADMIN_ROLE),
    canPublish:   allRoles.includes(MQ_PUBLISHER_ROLE)  || allRoles.includes(MQ_ADMIN_ROLE),
    isAdmin:      allRoles.includes(MQ_ADMIN_ROLE)
  };

  // --- Cache result ---
  try {
    await chrome.storage.session.set({
      [cacheKey]: { result, expiresAt: Date.now() + CACHE_TTL_MS }
    });
  } catch (_) {
    // Non-fatal — continue without caching
  }

  return result;
}

/**
 * Extract role name strings relevant to the given org and env from the /me response.
 * The Anypoint Platform API returns roles in a nested structure:
 *   data.user.memberOfOrganizations[].roles[] or data.roles[]
 */
function extractRoles(data, orgId, envId) {
  const roles = [];

  // Path 1: user.memberOfOrganizations[].roles[]
  const memberOrgs = data?.user?.memberOfOrganizations ?? [];
  for (const org of memberOrgs) {
    if (org.id !== orgId) continue;
    for (const role of org.roles ?? []) {
      // Some roles are env-scoped, some are org-wide
      if (!role.context_params?.envId || role.context_params.envId === envId) {
        roles.push(role.name);
      }
    }
  }

  // Path 2: top-level roles[] (older API versions)
  for (const role of data?.roles ?? []) {
    if (
      (!role.context_params?.org_id || role.context_params.org_id === orgId) &&
      (!role.context_params?.envId  || role.context_params.envId  === envId)
    ) {
      roles.push(role.name);
    }
  }

  return roles;
}
