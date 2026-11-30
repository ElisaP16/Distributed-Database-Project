(function () {
  const { CUST_CUTOFF, shardForCustomer } = window.SakilaAPI;

  const NODE_META = {
    1: { title: 'Node 1 · Central', schema: 'transactions_sakila', rule: 'All rows' },
    2: { title: 'Node 2 · Branch A', schema: 'transactions_sakila2', rule: `customer_id ≤ ${CUST_CUTOFF}` },
    3: { title: 'Node 3 · Branch B', schema: 'transactions_sakila3', rule: `customer_id > ${CUST_CUTOFF}` }
  };

  const state = {
    mode: 'mock', // 'mock' | 'live'
    selectedNode: null, // null = landing page, 1 | 2 | 3 = node detail view
    detailTab: 'payments', // 'payments' | 'concurrency' | 'recovery'
    search: '',
    staff: 'all',
    page: 1,
    limit: 8,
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

  function setStatusBadge(el, online) {
    el.className = `status-badge ${online ? 'online' : 'offline'}`;
    el.innerHTML = `<span class="dot"></span>${online ? 'Online' : 'Offline'}`;
  }

  // Navigation between Landing (3 nodes) and Node Detail
  function showLanding() {
    state.selectedNode = null;
    $('landingView').hidden = false;
    $('detailView').hidden = true;
    refreshStatus();
  }

  function openNode(nodeId) {
    state.selectedNode = Number(nodeId);
    window.SakilaAPI.mock.activeNode = state.selectedNode;
    state.page = 1;
    state.search = '';
    state.staff = 'all';
    $('searchInput').value = '';
    $('staffFilter').value = 'all';

    $('landingView').hidden = true;
    $('detailView').hidden = false;

    document.querySelectorAll('[data-switch-node]').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.switchNode) === state.selectedNode);
    });

    // Pick a sensible default Payment ID for concurrency testing on this node
    if (state.selectedNode === 3) $('concPaymentId').value = '101041';
    else $('concPaymentId').value = '101040';

    refreshAll();
  }

  function switchDetailTab(tabName) {
    state.detailTab = tabName;
    document.querySelectorAll('.detail-tab').forEach((btn) => {
      const match = btn.dataset.detailTab === tabName;
      btn.classList.toggle('active', match);
      btn.setAttribute('aria-selected', String(match));
    });
    ['payments', 'concurrency', 'recovery'].forEach((t) => {
      const panel = $(`subtab-${t}`);
      const match = t === tabName;
      panel.classList.toggle('active', match);
      panel.hidden = !match;
    });
  }

  // Sync top bar, landing cards, and detail banner with cluster status
  async function refreshStatus() {
    try {
      const status = await api().getStatus();

      // Consistency pill
      const badge = $('globalConsistencyBadge');
      const text = $('consistencyText');
      if (status.consistent) {
        badge.className = 'consistency-pill synced';
        text.textContent = 'Synced';
      } else {
        badge.className = 'consistency-pill drift';
        text.textContent = `${status.pendingTotal} Queued`;
      }

      // Landing cards
      [1, 2, 3].forEach((nid) => {
        const node = status.nodes[nid];
        const card = $(`landingNode${nid}`);
        card.classList.toggle('offline', !node.online);
        setStatusBadge($(`landingStatus${nid}`), node.online);
        $(`landingRows${nid}`).textContent = Number(node.count).toLocaleString();
        const pendEl = $(`landingPending${nid}`);
        pendEl.textContent = node.pending;
        pendEl.classList.toggle('warn', node.pending > 0);
      });

      // Detail header if viewing a node
      if (state.selectedNode) {
        const nid = state.selectedNode;
        const node = status.nodes[nid];
        const meta = NODE_META[nid];

        $('detailNodeTitle').textContent = meta.title;
        setStatusBadge($('detailNodeStatus'), node.online);
        $('detailNodeSchema').textContent = meta.schema;
        $('detailNodeRule').textContent = meta.rule;
        $('detailNodeRows').textContent = `${Number(node.count).toLocaleString()} rows`;
        $('detailNodePending').textContent = `${node.pending} queued`;
        $('detailNodePowerToggle').checked = node.online;
        $('detailPowerLabel').textContent = node.online ? 'Online' : 'Offline';
      }
    } catch (err) {
      if (state.mode === 'live') {
        showToast(`Live API unavailable. Switched to Mock.`, 'warn');
        setMode('mock');
      }
    }
  }

  // Render payments table for the currently selected node
  async function refreshPayments() {
    if (!state.selectedNode) return;
    const tbody = $('paymentsTableBody');

    try {
      const res = await api().getPayments({
        view: String(state.selectedNode),
        search: state.search,
        staff: state.staff,
        page: state.page,
        limit: state.limit
      });

      state.cachedRows = res.data;

      if (!res.data.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding: 30px; color: var(--text-muted);">No matching records.</td></tr>`;
      } else {
        tbody.innerHTML = res.data
          .map((row) => {
            const syncHtml =
              row.sync_status === 'PENDING'
                ? `<span class="status-badge pending"><span class="dot"></span>Queued</span>`
                : `<span class="status-badge online"><span class="dot"></span>Synced</span>`;

            return `
              <tr>
                <td class="mono"><strong>#${row.payment_id}</strong></td>
                <td class="mono">${row.customer_id}</td>
                <td class="num mono">$${Number(row.amount).toFixed(2)}</td>
                <td class="mono">${row.payment_date}</td>
                <td class="mono">#${row.staff_id}</td>
                <td>${syncHtml}</td>
                <td class="actions-col">
                  <div class="row-actions">
                    <button class="btn btn-secondary btn-sm" data-edit="${row.payment_id}" type="button">Edit</button>
                    <button class="btn btn-ghost btn-sm" data-delete="${row.payment_id}" type="button">Delete</button>
                  </div>
                </td>
              </tr>
            `;
          })
          .join('');
      }

      $('tableCountText').textContent = `${res.total} sample records`;
      $('pageIndicator').textContent = `${res.page} / ${res.totalPages}`;
      $('prevPageBtn').disabled = res.page <= 1;
      $('nextPageBtn').disabled = res.page >= res.totalPages;
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding: 32px; color: var(--err);">${err.message}</td></tr>`;
      $('tableCountText').textContent = 'Offline';
      $('prevPageBtn').disabled = true;
      $('nextPageBtn').disabled = true;
    }
  }

  // Render replication_log table
  async function refreshReplicationLog() {
    if (!state.selectedNode) return;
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
    if (state.selectedNode) {
      await refreshPayments();
      await refreshReplicationLog();
    }
  }

  function setMode(newMode) {
    state.mode = newMode;
    $('modeMockBtn').classList.toggle('active', newMode === 'mock');
    $('modeLiveBtn').classList.toggle('active', newMode === 'live');
    refreshAll();
  }

  // Modals
  function updateShardHint(val, isEdit) {
    const el = $('shardPreview');
    const n = Number(val);
    if (!val || Number.isNaN(n) || n < 1) {
      el.textContent = 'Target fragment updates automatically';
      return;
    }
    const shard = shardForCustomer(n);
    el.textContent = isEdit
      ? `Locked to Node ${shard} ↔ Node 1`
      : `Routes to Node ${shard} ↔ Node 1`;
  }

  function openPaymentModal(existing = null) {
    const isEdit = Boolean(existing);
    $('paymentModalTitle').textContent = isEdit ? `Edit #${existing.payment_id}` : 'Add Payment';
    $('editPaymentId').value = isEdit ? existing.payment_id : '';

    const cust = $('formCustomerId');
    cust.value = isEdit ? existing.customer_id : '';
    cust.disabled = isEdit;
    cust.placeholder = state.selectedNode === 3 ? 'e.g. 540 (> 485)' : 'e.g. 210 (≤ 485)';

    $('formAmount').value = isEdit ? Number(existing.amount).toFixed(2) : '';
    $('formStaffId').value = isEdit ? String(existing.staff_id) : '1';

    const nowLocal = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    $('formPaymentDate').value = isEdit ? existing.payment_date.replace(' ', 'T').slice(0, 16) : nowLocal;

    updateShardHint(cust.value, isEdit);
    $('paymentModalBackdrop').hidden = false;
  }

  function closePaymentModal() {
    $('paymentModalBackdrop').hidden = true;
  }

  function openDeleteModal(paymentId) {
    state.pendingDeleteId = Number(paymentId);
    const row = state.cachedRows.find((r) => r.payment_id === state.pendingDeleteId);
    const shard = row ? shardForCustomer(row.customer_id) : '?';
    $('deleteModalMessage').textContent = `Delete payment #${paymentId} from Node 1 and Node ${shard}?`;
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

  // Step 4 Presets
  async function runFailureCase(caseNum) {
    try {
      if (caseNum === 1) {
        await api().toggleNode(1, false);
        const res = await api().createPayment(
          { customer_id: 210, amount: 14.99, payment_date: new Date().toISOString().slice(0, 19), staff_id: 1 },
          2
        );
        showToast(`Node 1 offline · #${res.record.payment_id} queued on Node 2`, 'warn');
      } else if (caseNum === 2) {
        await api().toggleNode(1, true);
        const rec = await api().recoverAll();
        showToast(`Node 1 online · replayed ${rec.replayedCount} log(s)`, 'success');
      } else if (caseNum === 3) {
        await api().toggleNode(3, false);
        const res = await api().createPayment(
          { customer_id: 610, amount: 22.5, payment_date: new Date().toISOString().slice(0, 19), staff_id: 2 },
          1
        );
        showToast(`Node 3 offline · #${res.record.payment_id} queued on Node 1`, 'warn');
      } else if (caseNum === 4) {
        await api().toggleNode(3, true);
        const rec = await api().recoverAll();
        showToast(`Node 3 online · replayed ${rec.replayedCount} log(s)`, 'success');
      }
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function bindEvents() {
    // Landing node cards -> open node detail
    document.querySelectorAll('[data-open-node]').forEach((card) => {
      card.addEventListener('click', () => openNode(card.dataset.openNode));
    });

    // Back / Node switcher
    $('backToNodesBtn').addEventListener('click', showLanding);
    document.querySelectorAll('[data-switch-node]').forEach((btn) => {
      btn.addEventListener('click', () => openNode(btn.dataset.switchNode));
    });

    // Detail tabs
    document.querySelectorAll('.detail-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchDetailTab(btn.dataset.detailTab));
    });

    // Mode toggle
    $('modeMockBtn').addEventListener('click', () => setMode('mock'));
    $('modeLiveBtn').addEventListener('click', () => setMode('live'));

    // Node power toggle in detail header
    $('detailNodePowerToggle').addEventListener('change', async (e) => {
      if (!state.selectedNode) return;
      const online = e.target.checked;
      await api().toggleNode(state.selectedNode, online);
      showToast(`Node ${state.selectedNode} ${online ? 'online' : 'offline'}`, online ? 'success' : 'warn');
      await refreshAll();
    });

    // Table search, filter, pagination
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
    $('formCustomerId').addEventListener('input', (e) => {
      updateShardHint(e.target.value, Boolean($('editPaymentId').value));
    });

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
        const msg = res.queuedFor
          ? `#${id} saved on N${res.executedOn} · queued for N${res.queuedFor}`
          : `#${id} synced (N${res.executedOn} ↔ N${res.replicatedTo})`;
        showToast(msg, res.queuedFor ? 'warn' : 'success');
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
      try {
        const id = state.pendingDeleteId;
        const res = await api().deletePayment(id);
        const msg = res.queuedFor
          ? `#${id} deleted on N${res.executedOn} · queued for N${res.queuedFor}`
          : `#${id} deleted across N${res.executedOn} & N${res.replicatedTo}`;
        showToast(msg, res.queuedFor ? 'warn' : 'success');
        closeDeleteModal();
        await refreshAll();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Concurrency cases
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

    // Recovery controls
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
  showLanding();
})();
