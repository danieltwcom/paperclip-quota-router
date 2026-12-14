async function requestJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(15_000),
    headers: {
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Paperclip API ${options.method || "GET"} ${url} -> ${res.status}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : null;
}

export async function fetchAgents(baseUrl, companyId) {
  const raw = await requestJson(`${baseUrl}/api/companies/${companyId}/agents`);
  return Array.isArray(raw) ? raw : (raw?.agents ?? []);
}

export async function fetchRecentRuns(baseUrl, companyId, limit = 60) {
  const raw = await requestJson(`${baseUrl}/api/companies/${companyId}/heartbeat-runs?limit=${limit}`);
  return Array.isArray(raw) ? raw : (raw?.runs ?? []);
}

export async function patchAgent(baseUrl, agentId, payload) {
  return requestJson(`${baseUrl}/api/agents/${agentId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function resetAgentSession(baseUrl, agentId) {
  return requestJson(`${baseUrl}/api/agents/${agentId}/runtime-state/reset-session`, {
    method: "POST",
    body: "{}",
  });
}
