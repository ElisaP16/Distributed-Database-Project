/**
 * REST API Client for Sakila DDB Frontend
 */
(function (global) {
  async function req(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(json.error || `Request failed (${res.status})`);
      error.status = res.status;
      error.maintenance = Boolean(json.maintenance);
      throw error;
    }
    return json;
  }

  global.SakilaAPI = {
    getMaintenance() {
      return req('/api/maintenance');
    },

    getStatus() {
      return req('/api/status');
    },

    getPayments({ search = '', searchField = 'payment_id', staff = 'all', page = 1, limit = 100 } = {}) {
      const params = new URLSearchParams({
        search,
        searchField,
        staff,
        page: String(page),
        limit: String(limit)
      });
      return req(`/api/payments?${params.toString()}`);
    },

    createPayment(payload) {
      return req('/api/payments', { method: 'POST', body: JSON.stringify(payload) });
    },

    updatePayment(id, payload) {
      return req(`/api/payments/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
    },

    deletePayment(id) {
      return req(`/api/payments/${id}`, { method: 'DELETE' });
    },

    toggleNode(nodeId, online) {
      return req(`/api/nodes/${nodeId}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ online })
      });
    },

    getReplicationLog() {
      return req('/api/replication-log');
    },

    recoverAll() {
      return req('/api/nodes/recover', { method: 'POST' });
    },

    simulateConcurrency(payload) {
      return req('/api/simulate/concurrency', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }
  };
})(window);
