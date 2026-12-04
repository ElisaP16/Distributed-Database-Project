(function () {
  const api = window.SakilaAPI;

  const state = {
    activeTab: 'payments',
    search: '',
    searchField: 'payment_id',
    staff: 'all',
    page: 1,
    limit: 100,
    selectedConcCase: 1,
    cachedRows: [],
    maintenanceActive: false,
    lastSyncCompletedAt: null
  };

  const $ = (id) => document.getElementById(id);

  function nowLocalInput() {
    return new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }

  function showToast(message, type = 'success') {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function setMaintenanceMode(active, message) {
    if (state.maintenanceActive === active) {
      if (active) $('maintenanceBanner').textContent = message || 'System maintenance is in progress.';
      return;
    }

    state.maintenanceActive = active;
    const banner = $('maintenanceBanner');
    banner.hidden = !active;
    banner.textContent = active
      ? message || 'System maintenance is in progress while database nodes synchronize.'
      : '';

    if (active) {
      document.querySelectorAll('button, input, select').forEach((control) => {
        control.dataset.disabledBeforeMaintenance = String(control.disabled);
        control.disabled = true;
      });
      document.querySelectorAll('.modal-backdrop').forEach((modal) => {
        modal.hidden = true;
      });
      state.cachedRows = [];
      $('paymentsTableBody').innerHTML = `
        <tr><td colspan="6" style="text-align:center; padding: 30px; color: var(--text-muted);">
          Payments are temporarily hidden during system maintenance.
        </td></tr>`;
      $('recordSummary').textContent = 'System maintenance in progress';
      $('tableCountText').textContent = 'Rows hidden during synchronization';
      $('pageIndicator').textContent = '—';
    } else {
      document.querySelectorAll('[data-disabled-before-maintenance]').forEach((control) => {
        control.disabled = control.dataset.disabledBeforeMaintenance === 'true';
        delete control.dataset.disabledBeforeMaintenance;
      });
    }
  }

  function applyMaintenanceStatus(maintenance = {}) {
    const active = Boolean(maintenance.active);
    if (
      active &&
      maintenance.startedAt &&
      state.lastSyncCompletedAt &&
      Date.parse(state.lastSyncCompletedAt) >= Date.parse(maintenance.startedAt)
    ) {
      return;
    }

    const wasActive = state.maintenanceActive;
    setMaintenanceMode(active, maintenance.message);

    if (wasActive && !active) {
      if (
        maintenance.completedAt &&
        maintenance.completedAt !== state.lastSyncCompletedAt
      ) {
        showToast('Sync is complete. New transactions will use primary Node 1.', 'success');
      } else if (maintenance.error) {
        showToast('Synchronization stopped before completion.', 'error');
      }
    }
    if (maintenance.completedAt) state.lastSyncCompletedAt = maintenance.completedAt;
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.detail-tab').forEach((btn) => {
      const match = btn.dataset.tab === tabName;
      btn.classList.toggle('active', match);
      btn.setAttribute('aria-selected', String(match));
    });
    ['payments', 'concurrency', 'recovery'].forEach((t) => {
      const panel = $(`tab-${t}`);
      const match = t === tabName;
      panel.classList.toggle('active', match);
      panel.hidden = !match;
    });
  }

  async function refreshStatus({ silent = false } = {}) {
    try {
      const status = await api.getStatus();
      applyMaintenanceStatus(status.maintenance);
      const badge = $('globalConsistencyBadge');
      const text = $('consistencyText');

      if (state.maintenanceActive) {
        badge.className = 'consistency-pill drift';
        text.textContent = 'Maintenance';
        return true;
      }

      if (status.consistent) {
        badge.className = 'consistency-pill synced';
        text.textContent = 'Synced';
      } else {
        badge.className = 'consistency-pill drift';
        text.textContent = `${status.pendingTotal} Queued`;
      }
      return true;
    } catch (err) {
      const badge = $('globalConsistencyBadge');
      badge.className = 'consistency-pill drift';
      $('consistencyText').textContent = state.maintenanceActive ? 'Maintenance' : 'Offline';
      if (!silent) showToast(err.message || 'Database API unreachable.', 'error');
      return false;
    }
  }

  async function refreshPayments() {
    const tbody = $('paymentsTableBody');
    if (state.maintenanceActive) return;

    try {
      const res = await api.getPayments({
        search: state.search,
        searchField: state.searchField,
        staff: state.staff,
        page: state.page,
        limit: state.limit
      });

      if (state.maintenanceActive) return;

      state.page = res.page;
      state.cachedRows = res.data;

      if (res.data.length && !$('concPaymentId').dataset.userEdited) {
        $('concPaymentId').value = res.data[0].payment_id;
      }

      if (!res.data.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding: 30px; color: var(--text-muted);">No matching records.</td></tr>`;
      } else {
        tbody.innerHTML = res.data
          .map(
            (row) => `
              <tr>
                <td class="mono"><strong>#${row.payment_id}</strong></td>
                <td class="mono">${row.customer_id}</td>
                <td class="num mono">$${Number(row.amount).toFixed(2)}</td>
                <td class="mono">${row.payment_date}</td>
                <td class="mono">#${row.staff_id}</td>
                <td class="actions-col">
                  <div class="row-actions">
                    <button class="btn btn-secondary btn-sm" data-fill-edit="${row.payment_id}" type="button">Edit</button>
                    <button class="btn btn-ghost btn-sm" data-fill-delete="${row.payment_id}" type="button">Delete</button>
                  </div>
                </td>
              </tr>
            `
          )
          .join('');
      }

      const startIdx = res.total === 0 ? 0 : (res.page - 1) * res.limit + 1;
      const endIdx = Math.min(res.page * res.limit, res.total);
      $('recordSummary').textContent = `Showing rows ${startIdx}–${endIdx} of ${res.total.toLocaleString()}`;
      $('tableCountText').textContent = `${res.data.length} rows displayed (${res.total.toLocaleString()} total)`;
      $('pageIndicator').textContent = `${res.page} / ${res.totalPages}`;
      $('prevPageBtn').disabled = res.page <= 1;
      $('nextPageBtn').disabled = res.page >= res.totalPages;
    } catch (err) {
      if (err.maintenance) {
        applyMaintenanceStatus({ active: true, message: err.message });
        return;
      }
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding: 32px; color: var(--err);"></td></tr>';
      tbody.querySelector('td').textContent = err.message;
      $('tableCountText').textContent = 'Error loading rows';
      $('prevPageBtn').disabled = true;
      $('nextPageBtn').disabled = true;
    }
  }

  async function refreshReplicationLog() {
    try {
      const logs = await api.getReplicationLog();
      const tbody = $('replicationLogBody');
      if (!logs.length) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding: 28px; color: var(--text-muted);">No queued or replayed logs.</td></tr>`;
        return;
      }

      tbody.innerHTML = logs
        .map((l) => {
          const pill =
            l.status === 'APPLIED' || l.status === 'COMPLETE'
              ? `<span class="status-badge online"><span class="dot"></span>Applied</span>`
              : `<span class="status-badge pending"><span class="dot"></span>Pending</span>`;
          const payload =
            l.operation === 'DELETE'
              ? `cust ${l.payload.customer_id}`
              : `cust ${l.payload.customer_id} · $${Number(l.payload.amount).toFixed(2)}`;
          return `
            <tr>
              <td class="mono">#${l.log_id}</td>
              <td class="mono">${l.created_at.slice(11)}</td>
              <td class="mono">N${l.origin_node}</td>
              <td class="mono">N${l.target_node}</td>
              <td class="mono"><strong>${l.operation}</strong></td>
              <td class="mono">#${l.payment_id}</td>
              <td class="mono">${payload}</td>
              <td>${pill}</td>
            </tr>
          `;
        })
        .join('');
    } catch (err) {
      console.error(err);
    }
  }

  async function refreshAll() {
    const ok = await refreshStatus();
    if (!ok) return;
    if (state.maintenanceActive) return;
    await refreshPayments();
    await refreshReplicationLog();
  }

  async function pollMaintenanceStatus() {
    try {
      const wasActive = state.maintenanceActive;
      const maintenance = await api.getMaintenance();
      applyMaintenanceStatus(maintenance);
      if (wasActive && !state.maintenanceActive) {
        await refreshAll();
      }
    } catch (err) {
      console.error('Failed to check maintenance status:', err);
    }
  }

  // Concurrency Runner
  async function handleRunConcurrency() {
    const btn = $('runConcurrencyBtn');
    const badge = $('concResultBadge');
    btn.disabled = true;
    badge.className = 'status-badge pending';
    badge.innerHTML = '<span class="dot"></span>Running';

    try {
      const res = await api.simulateConcurrency({
        caseNum: state.selectedConcCase,
        paymentId: Number($('concPaymentId').value),
        isolation: $('concIsolation').value,
        delayMs: Number($('concDelay').value),
        writeOp: $('concWriteOp').value,
        amountA: Number($('concAmountA').value),
        amountB: Number($('concAmountB').value)
      });

      $('concFinalN1').textContent = res.finalState[1];
      $('concFinalN2').textContent = res.finalState[2];
      $('concFinalN3').textContent = res.finalState[3];

      $('concTimeline').innerHTML = res.timeline
        .map(
          (step) => `
            <div class="timeline-step">
              <span class="mono muted">${step.time}</span>
              <span class="tx-tag ${step.txClass === 'sys' ? 'sys' : ''}">${step.tx}</span>
              <span>${step.detail}</span>
            </div>
          `
        )
        .join('');

      badge.className = `status-badge ${res.consistent ? 'online' : 'offline'}`;
      badge.innerHTML = `<span class="dot"></span>${res.consistent ? 'Consistent' : 'Conflict'}`;
      await refreshAll();
    } catch (err) {
      badge.className = 'status-badge offline';
      badge.innerHTML = '<span class="dot"></span>Error';
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // Recovery Presets
  async function runFailureCase(caseNum) {
    try {
      if (caseNum === 1) {
        await api.toggleNode(1, false);
        const res = await api.createPayment(
          { customer_id: 210, amount: 14.99, payment_date: nowLocalInput(), staff_id: 1 },
          2
        );
        showToast(`Case 1: #${res.record.payment_id} queued for Central`, 'warn');
      } else if (caseNum === 2) {
        await api.toggleNode(1, true);
        const rec = await api.recoverAll();
        showToast(`Case 2: Replayed ${rec.replayedCount} log(s) to Central`, 'success');
      } else if (caseNum === 3) {
        await api.toggleNode(3, false);
        const res = await api.createPayment(
          { customer_id: 610, amount: 22.5, payment_date: nowLocalInput(), staff_id: 2 },
          1
        );
        showToast(`Case 3: #${res.record.payment_id} queued for Branch`, 'warn');
      } else if (caseNum === 4) {
        await api.toggleNode(3, true);
        const rec = await api.recoverAll();
        showToast(`Case 4: Replayed ${rec.replayedCount} log(s) to Branch`, 'success');
      }
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function bindEvents() {
    // Default timestamps on Create & Update forms
    $('createPaymentDate').value = nowLocalInput();
    $('updatePaymentDate').value = nowLocalInput();

    // Tabs
    document.querySelectorAll('.detail-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Search, filter, refresh, pagination
    $('searchInput').addEventListener('input', (e) => {
      state.search = e.target.value;
      state.page = 1;
      refreshPayments();
    });

    $('searchField').addEventListener('change', (e) => {
      state.searchField = e.target.value;
      $('searchInput').placeholder =
        state.searchField === 'customer_id'
          ? 'Search by exact Customer ID...'
          : 'Search by exact Payment ID...';
      state.page = 1;
      refreshPayments();
    });

    $('staffFilter').addEventListener('change', (e) => {
      state.staff = e.target.value;
      state.page = 1;
      refreshPayments();
    });

    $('refreshBtn').addEventListener('click', refreshAll);

    $('prevPageBtn').addEventListener('click', () => {
      if (state.page > 1) {
        state.page -= 1;
        refreshPayments();
      }
    });

    $('nextPageBtn').addEventListener('click', () => {
      state.page += 1;
      refreshPayments();
    });

    // Modal open / close helpers
    function openModal(id) {
      $(id).hidden = false;
    }

    function closeModal(id) {
      $(id).hidden = true;
    }

    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });

    ['createModalBackdrop', 'updateModalBackdrop', 'deleteModalBackdrop'].forEach((id) => {
      $(id).addEventListener('click', (e) => {
        if (e.target === $(id)) closeModal(id);
      });
    });

    // Create button under search bar
    $('openCreateModalBtn').addEventListener('click', () => {
      $('createPaymentDate').value = nowLocalInput();
      openModal('createModalBackdrop');
      $('createCustomerId').focus();
    });

    // Table Edit / Delete buttons open the respective modal pre-filled
    $('paymentsTableBody').addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-fill-edit]');
      if (editBtn) {
        const row = state.cachedRows.find((r) => r.payment_id === Number(editBtn.dataset.fillEdit));
        if (row) {
          $('updatePaymentId').value = row.payment_id;
          $('updateCustomerId').value = row.customer_id;
          $('updateAmount').value = Number(row.amount).toFixed(2);
          $('updateStaffId').value = String(row.staff_id);
          $('updatePaymentDate').value = row.payment_date.replace(' ', 'T').slice(0, 16);
          openModal('updateModalBackdrop');
          $('updateAmount').focus();
        }
        return;
      }

      const delBtn = e.target.closest('[data-fill-delete]');
      if (delBtn) {
        $('deletePaymentId').value = delBtn.dataset.fillDelete;
        openModal('deleteModalBackdrop');
      }
    });

    // CREATE Form
    $('createForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api.createPayment({
          customer_id: Number($('createCustomerId').value),
          amount: Number($('createAmount').value),
          staff_id: Number($('createStaffId').value),
          payment_date: $('createPaymentDate').value
        });
        const msg = res.queuedFor
          ? `Created #${res.record.payment_id} (queued for Node ${res.queuedFor})`
          : `Created #${res.record.payment_id} and replicated`;
        showToast(msg, res.queuedFor ? 'warn' : 'success');
        $('createCustomerId').value = '';
        $('createAmount').value = '';
        $('createPaymentDate').value = nowLocalInput();
        closeModal('createModalBackdrop');
        await refreshAll();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // UPDATE Form
    $('updateForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = Number($('updatePaymentId').value);
      try {
        const res = await api.updatePayment(id, {
          amount: Number($('updateAmount').value),
          staff_id: Number($('updateStaffId').value),
          payment_date: $('updatePaymentDate').value
        });
        const msg = res.queuedFor
          ? `Updated #${id} (queued for Node ${res.queuedFor})`
          : `Updated #${id} and replicated`;
        showToast(msg, res.queuedFor ? 'warn' : 'success');
        closeModal('updateModalBackdrop');
        await refreshAll();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // DELETE Form
    $('deleteForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = Number($('deletePaymentId').value);
      const btn = $('deleteForm').querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        const res = await api.deletePayment(id);
        const msg = res.queuedFor
          ? `Deleted #${id} (queued for Node ${res.queuedFor})`
          : `Deleted #${id} across nodes`;
        showToast(msg, res.queuedFor ? 'warn' : 'success');
        $('deletePaymentId').value = '';
        closeModal('deleteModalBackdrop');
        await refreshAll();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    // Concurrency
    $('concPaymentId').addEventListener('input', (e) => {
      e.target.dataset.userEdited = '1';
    });

    document.querySelectorAll('#concurrencyCases .case-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#concurrencyCases .case-pill').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.selectedConcCase = Number(btn.dataset.case);
        $('concAmountsRow').style.display = state.selectedConcCase === 1 ? 'none' : 'grid';
      });
    });
    $('concAmountsRow').style.display = 'none';
    $('runConcurrencyBtn').addEventListener('click', handleRunConcurrency);

    // Recovery
    $('triggerRecoveryBtn').addEventListener('click', async () => {
      try {
        const rec = await api.recoverAll();
        showToast(
          rec.replayedCount > 0 ? `Replayed ${rec.replayedCount} queued log(s)` : 'Nothing to replay',
          rec.replayedCount > 0 ? 'success' : 'warn'
        );
        await refreshAll();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.querySelectorAll('[data-failure-case]').forEach((btn) => {
      btn.addEventListener('click', () => runFailureCase(Number(btn.dataset.failureCase)));
    });
  }

  bindEvents();
  refreshAll();
  window.setInterval(pollMaintenanceStatus, 1500);
})();
