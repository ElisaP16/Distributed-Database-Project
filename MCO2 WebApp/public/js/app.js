(function () {
  const state = {
    mode: 'mock', // 'mock' | 'live'
    activeTab: 'payments', // 'payments' | 'concurrency' | 'recovery'
    search: '',
    staff: 'all',
    page: 1,
    limit: 100,
    selectedConcCase: 1,
    pendingDeleteId: null,
    cachedRows: []
  };

  const $ = (id) => document.getElementById(id);
  const api = () => (state.mode === 'live' ? window.SakilaAPI.live : window.SakilaAPI.mock);

  function showToast(message, type = 'success') {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3600);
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

  async function refreshStatus() {
    try {
      const status = await api().getStatus();
      const badge = $('globalConsistencyBadge');
      const text = $('consistencyText');

      if (status.consistent) {
        badge.className = 'consistency-pill synced';
        text.textContent = 'Synced';
      } else {
        badge.className = 'consistency-pill drift';
        text.textContent = `${status.pendingTotal} Queued`;
      }
    } catch (err) {
      if (state.mode === 'live') {
        showToast('Live API unavailable. Switched to Mock.', 'warn');
        setMode('mock');
      }
    }
  }

  async function refreshPayments() {
    const tbody = $('paymentsTableBody');

    try {
      const res = await api().getPayments({
        search: state.search,
        staff: state.staff,
        page: state.page,
        limit: state.limit
      });

      state.cachedRows = res.data;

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
                    <button class="btn btn-secondary btn-sm" data-edit="${row.payment_id}" type="button">Edit</button>
                    <button class="btn btn-ghost btn-sm" data-delete="${row.payment_id}" type="button">Delete</button>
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
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding: 32px; color: var(--err);">${err.message}</td></tr>`;
      $('tableCountText').textContent = 'Error loading rows';
      $('prevPageBtn').disabled = true;
      $('nextPageBtn').disabled = true;
    }
  }

  async function refreshReplicationLog() {
    try {
      const logs = await api().getReplicationLog();
      const tbody = $('replicationLogBody');
      if (!logs.length) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding: 28px; color: var(--text-muted);">No queued or replayed logs.</td></tr>`;
        return;
      }

      tbody.innerHTML = logs
        .map((l) => {
          const pill =
            l.status === 'APPLIED'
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
    await refreshStatus();
    await refreshPayments();
    await refreshReplicationLog();
  }

  function setMode(newMode) {
    state.mode = newMode;
    $('modeMockBtn').classList.toggle('active', newMode === 'mock');
    $('modeLiveBtn').classList.toggle('active', newMode === 'live');
    refreshAll();
  }

  // Modals
  function openPaymentModal(existing = null) {
    const isEdit = Boolean(existing);
    $('paymentModalTitle').textContent = isEdit ? `Edit #${existing.payment_id}` : 'Add Payment';
    $('editPaymentId').value = isEdit ? existing.payment_id : '';

    const cust = $('formCustomerId');
    cust.value = isEdit ? existing.customer_id : '';
    cust.disabled = isEdit;

    $('formAmount').value = isEdit ? Number(existing.amount).toFixed(2) : '';
    $('formStaffId').value = isEdit ? String(existing.staff_id) : '1';

    const nowLocal = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    $('formPaymentDate').value = isEdit ? existing.payment_date.replace(' ', 'T').slice(0, 16) : nowLocal;

    $('paymentModalBackdrop').hidden = false;
  }

  function closePaymentModal() {
    $('paymentModalBackdrop').hidden = true;
  }

  function openDeleteModal(paymentId) {
    state.pendingDeleteId = Number(paymentId);
    $('deleteModalMessage').textContent = `Delete payment #${paymentId}?`;
    $('deleteModalBackdrop').hidden = false;
  }

  function closeDeleteModal() {
    state.pendingDeleteId = null;
    $('deleteModalBackdrop').hidden = true;
  }

  // Concurrency Runner
  async function handleRunConcurrency() {
    const btn = $('runConcurrencyBtn');
    const badge = $('concResultBadge');
    btn.disabled = true;
    badge.className = 'status-badge pending';
    badge.innerHTML = '<span class="dot"></span>Running';

    try {
      const res = await api().simulateConcurrency({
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
        await api().toggleNode(1, false);
        const res = await api().createPayment(
          { customer_id: 210, amount: 14.99, payment_date: new Date().toISOString().slice(0, 19), staff_id: 1 },
          2
        );
        showToast(`Case 1: #${res.record.payment_id} queued for Central`, 'warn');
      } else if (caseNum === 2) {
        await api().toggleNode(1, true);
        const rec = await api().recoverAll();
        showToast(`Case 2: Replayed ${rec.replayedCount} log(s) to Central`, 'success');
      } else if (caseNum === 3) {
        await api().toggleNode(3, false);
        const res = await api().createPayment(
          { customer_id: 610, amount: 22.5, payment_date: new Date().toISOString().slice(0, 19), staff_id: 2 },
          1
        );
        showToast(`Case 3: #${res.record.payment_id} queued for Branch`, 'warn');
      } else if (caseNum === 4) {
        await api().toggleNode(3, true);
        const rec = await api().recoverAll();
        showToast(`Case 4: Replayed ${rec.replayedCount} log(s) to Branch`, 'success');
      }
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function bindEvents() {
    // Tabs
    document.querySelectorAll('.detail-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Mode toggle
    $('modeMockBtn').addEventListener('click', () => setMode('mock'));
    $('modeLiveBtn').addEventListener('click', () => setMode('live'));

    // Search, filter, pagination
    $('searchInput').addEventListener('input', (e) => {
      state.search = e.target.value;
      state.page = 1;
      refreshPayments();
    });

    $('staffFilter').addEventListener('change', (e) => {
      state.staff = e.target.value;
      state.page = 1;
      refreshPayments();
    });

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

    // Row actions
    $('paymentsTableBody').addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) {
        const row = state.cachedRows.find((r) => r.payment_id === Number(editBtn.dataset.edit));
        if (row) openPaymentModal(row);
        return;
      }
      const delBtn = e.target.closest('[data-delete]');
      if (delBtn) openDeleteModal(delBtn.dataset.delete);
    });

    // Add / Edit Modal
    $('openAddModalBtn').addEventListener('click', () => openPaymentModal(null));
    $('closePaymentModalBtn').addEventListener('click', closePaymentModal);
    $('cancelPaymentModalBtn').addEventListener('click', closePaymentModal);

    $('paymentForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const editId = $('editPaymentId').value;
      const payload = {
        customer_id: Number($('formCustomerId').value),
        amount: Number($('formAmount').value),
        staff_id: Number($('formStaffId').value),
        payment_date: $('formPaymentDate').value
      };

      try {
        const res = editId
          ? await api().updatePayment(editId, payload)
          : await api().createPayment(payload);

        const id = editId || res.record.payment_id;
        showToast(editId ? `Payment #${id} updated.` : `Payment #${id} added.`, 'success');
        closePaymentModal();
        await refreshAll();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Delete Modal
    $('closeDeleteModalBtn').addEventListener('click', closeDeleteModal);
    $('cancelDeleteBtn').addEventListener('click', closeDeleteModal);
    $('confirmDeleteBtn').addEventListener('click', async () => {
      if (!state.pendingDeleteId) return;
      const btn = $('confirmDeleteBtn');
      btn.disabled = true;
      try {
        const id = state.pendingDeleteId;
        await api().deletePayment(id);
        showToast(`Payment #${id} deleted.`, 'success');
        closeDeleteModal();
        await refreshAll();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    // Concurrency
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
      const rec = await api().recoverAll();
      showToast(
        rec.replayedCount > 0 ? `Replayed ${rec.replayedCount} queued log(s)` : 'Nothing to replay',
        rec.replayedCount > 0 ? 'success' : 'warn'
      );
      await refreshAll();
    });

    document.querySelectorAll('[data-failure-case]').forEach((btn) => {
      btn.addEventListener('click', () => runFailureCase(Number(btn.dataset.failureCase)));
    });
  }

  bindEvents();
  refreshAll();
})();
