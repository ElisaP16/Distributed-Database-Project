/* Optional UI component. Add <section id="node-status-panel"></section> to an existing page. */
(() => {
  'use strict';
  const root = document.getElementById('node-status-panel');
  if (!root) return;
  const endpoint = root.dataset.endpoint || '/api/monitoring/status';
  const interval = Number(root.dataset.refreshMs || 5000);

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }

  async function refresh() {
    try {
      const response = await fetch(endpoint, { headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const peers = Array.isArray(data.peers) ? data.peers : [];
      root.innerHTML = `<div class="mco2-node-monitor"><strong>${escapeHtml(data.nodeId)} peer status</strong>` +
        `<span>UP: ${Number(data.summary?.up || 0)} | DEGRADED: ${Number(data.summary?.degraded || 0)} | DOWN: ${Number(data.summary?.down || 0)}</span>` +
        `<ul>${peers.map(peer => `<li><strong>${escapeHtml(peer.nodeId)}</strong>: ${escapeHtml(peer.state)}${peer.latencyMs == null ? '' : ` (${Number(peer.latencyMs)} ms)`}</li>`).join('')}</ul>` +
        `<small>Last refreshed: ${escapeHtml(data.checkedAt)}</small></div>`;
    } catch (error) {
      root.textContent = `Node monitor unavailable: ${error.message}`;
    }
  }

  void refresh();
  window.setInterval(refresh, interval);
})();
