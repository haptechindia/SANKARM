import {
  deleteCardCascade,
  deleteItem,
  generateId,
  getMeta,
  loadAllData,
  putItem,
  replaceAllData,
  setMeta
} from './db.js';
import {
  decryptBackup,
  encryptBackup,
  hashPin,
  verifyPin
} from './crypto.js';
import {
  diffDaysISO,
  formatCardDigits,
  formatDateDDMMYYYY,
  formatINR,
  formatMonthLabel,
  generateDueICS,
  todayISO
} from './format.js';
import {
  computeCardLedger,
  computeDashboardSummary,
  computeMonthlyHistory,
  getCycleKeyForDate,
  isMe,
  normalizeOwner
} from './ledger.js';
import { buildXLSXBlob } from './xlsx.js';

const state = {
  cards: [],
  purchases: [],
  payments: [],
  statements: [],
  activeTab: 'dashboard',
  revealedCardIds: new Set(),
  filters: {
    historyMonth: todayISO().slice(0, 7),
    historyCardId: 'all',
    historyOwner: 'all',
    purchaseCardId: 'all',
    purchaseSearch: '',
    paymentCardId: 'all'
  },
  pin: {
    mode: 'unlock', // 'setup-1' | 'setup-2' | 'unlock' | 'change-1' | 'change-2'
    firstPin: '',
    buffer: '',
    storedPin: null,
    unlocked: false,
    hiddenAt: null
  }
};

// ---------- Helpers ----------

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function getCardMap() {
  return new Map(state.cards.map((c) => [c.id, c]));
}

function getUniqueOwners() {
  const set = new Set(['Me']);
  for (const c of state.cards) {
    set.add(normalizeOwner(c.owner));
  }
  return Array.from(set);
}

// ---------- PIN Lock ----------

function updatePinUI() {
  const dots = document.querySelectorAll('#pin-dots span');
  dots.forEach((dot, idx) => {
    dot.classList.toggle('filled', idx < state.pin.buffer.length);
  });

  const subtitle = document.getElementById('pin-subtitle');
  if (state.pin.mode === 'setup-1') subtitle.textContent = 'Create a 6-digit PIN to lock this app';
  else if (state.pin.mode === 'setup-2') subtitle.textContent = 'Re-enter your 6-digit PIN to confirm';
  else if (state.pin.mode === 'change-1') subtitle.textContent = 'Enter your new 6-digit PIN';
  else if (state.pin.mode === 'change-2') subtitle.textContent = 'Confirm your new 6-digit PIN';
  else subtitle.textContent = 'Enter your 6-digit PIN';
}

function showPinScreen(mode) {
  state.pin.mode = mode;
  state.pin.buffer = '';
  state.pin.firstPin = '';
  document.getElementById('pin-error').textContent = '';
  document.getElementById('pin-screen').classList.remove('hidden');
  document.getElementById('app-shell').classList.add('hidden');
  updatePinUI();
}

function unlockAppShell() {
  state.pin.unlocked = true;
  state.pin.buffer = '';
  document.getElementById('pin-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  renderAll();
  checkBackupReminder();
}

async function handlePinKey(key) {
  const errorEl = document.getElementById('pin-error');
  errorEl.textContent = '';

  if (key === 'clear') {
    state.pin.buffer = '';
    updatePinUI();
    return;
  }
  if (key === 'back') {
    state.pin.buffer = state.pin.buffer.slice(0, -1);
    updatePinUI();
    return;
  }
  if (!/^\d$/.test(key) || state.pin.buffer.length >= 6) return;

  state.pin.buffer += key;
  updatePinUI();

  if (state.pin.buffer.length < 6) return;

  const entered = state.pin.buffer;

  if (state.pin.mode === 'setup-1' || state.pin.mode === 'change-1') {
    state.pin.firstPin = entered;
    state.pin.buffer = '';
    state.pin.mode = state.pin.mode === 'setup-1' ? 'setup-2' : 'change-2';
    updatePinUI();
    return;
  }

  if (state.pin.mode === 'setup-2' || state.pin.mode === 'change-2') {
    if (entered !== state.pin.firstPin) {
      errorEl.textContent = 'PINs did not match. Try again.';
      state.pin.buffer = '';
      state.pin.firstPin = '';
      state.pin.mode = state.pin.mode === 'setup-2' ? 'setup-1' : 'change-1';
      updatePinUI();
      return;
    }
    const hashed = await hashPin(entered);
    await setMeta('appPin', hashed);
    state.pin.storedPin = hashed;
    showToast('6-digit PIN saved');
    unlockAppShell();
    return;
  }

  // Unlock mode
  const ok = await verifyPin(entered, state.pin.storedPin);
  if (ok) {
    unlockAppShell();
  } else {
    errorEl.textContent = 'Incorrect PIN. Please try again.';
    state.pin.buffer = '';
    updatePinUI();
  }
}

// ---------- Monthly Backup Reminder ----------

async function checkBackupReminder() {
  const banner = document.getElementById('backup-banner');
  const hasData = state.cards.length > 0 || state.purchases.length > 0;
  if (!hasData) {
    banner.classList.add('hidden');
    return;
  }

  const now = Date.now();
  const snoozeUntil = await getMeta('backupSnoozeUntil', 0);
  if (snoozeUntil && now < snoozeUntil) {
    banner.classList.add('hidden');
    return;
  }

  const lastBackupAt = await getMeta('lastBackupAt', null);
  if (!lastBackupAt) {
    banner.classList.remove('hidden');
    return;
  }

  const daysSince = (now - new Date(lastBackupAt).getTime()) / (1000 * 60 * 60 * 24);
  if (daysSince >= 30) {
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

// ---------- Modal System ----------

function openModal(title, bodyHTML, onMount) {
  document.getElementById('modal-title').textContent = title;
  const body = document.getElementById('modal-body');
  body.innerHTML = bodyHTML;
  document.getElementById('modal-backdrop').classList.remove('hidden');
  if (typeof onMount === 'function') onMount(body);
}

function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
  document.getElementById('modal-body').innerHTML = '';
}

// ---------- Navigation & Rendering ----------

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  renderAll();
}

function renderAll() {
  if (!state.pin.unlocked) return;
  renderDashboard();
  renderCards();
  renderPurchases();
  renderPayments();
  renderSettings();
}

// ---------- TAB 1: DASHBOARD ----------

function renderDashboard() {
  const container = document.getElementById('tab-dashboard');
  const today = todayISO();
  const summary = computeDashboardSummary(state, today);

  const duesHTML =
    summary.dues.length === 0
      ? `<div class="empty-state">No pending credit card dues right now.</div>`
      : summary.dues
          .map(({ card, cycle }) => {
            const days = cycle.daysUntilDue;
            let badgeClass = 'pill-primary';
            let cardHighlight = '';
            let dueLabel = `Due in ${days} days`;

            if (days < 0) {
              badgeClass = 'pill-danger';
              cardHighlight = 'card-highlight-danger';
              dueLabel = `Overdue by ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'}`;
            } else if (days === 0) {
              badgeClass = 'pill-danger';
              cardHighlight = 'card-highlight-warn';
              dueLabel = 'Due TODAY';
            } else if (days <= 5) {
              badgeClass = 'pill-warn';
              cardHighlight = 'card-highlight-warn';
              dueLabel = `Due in ${days} day${days === 1 ? '' : 's'}`;
            }

            return `
              <div class="card ${cardHighlight}">
                <div class="row-between">
                  <div>
                    <strong>${esc(card.nickname)}</strong>
                    <div class="muted">${esc(card.bank)} • ${esc(normalizeOwner(card.owner))}</div>
                  </div>
                  <span class="pill ${badgeClass}">${esc(dueLabel)}</span>
                </div>
                <div class="row-between" style="margin-top:10px;">
                  <div>
                    <div class="muted">Due Date: <strong>${formatDateDDMMYYYY(cycle.dueDateISO)}</strong></div>
                    <div class="muted">Bill (${formatMonthLabel(cycle.cycleKey)}): ${formatINR(cycle.billedAmount)} • Paid: ${formatINR(cycle.paidAmount)}</div>
                    ${cycle.minimumDue > 0 ? `<div class="muted">Min Due: ${formatINR(cycle.minimumDue)}</div>` : ''}
                  </div>
                  <div style="text-align:right;">
                    <div class="muted">Balance</div>
                    <strong style="font-size:1.15rem;">${formatINR(cycle.balance)}</strong>
                  </div>
                </div>
                <div class="row-wrap" style="margin-top:12px;">
                  <button type="button" class="btn btn-sm btn-primary" data-action="quick-pay" data-card-id="${esc(card.id)}" data-cycle-key="${esc(cycle.cycleKey)}">Pay Now</button>
                  <button type="button" class="btn btn-sm btn-outline" data-action="add-ics" data-card-id="${esc(card.id)}" data-cycle-key="${esc(cycle.cycleKey)}">📅 Add to Calendar</button>
                </div>
              </div>
            `;
          })
          .join('');

  const friendsHTML =
    summary.owedPerFriend.length === 0
      ? `<div class="empty-state">No friend-owned cards added yet.</div>`
      : summary.owedPerFriend
          .map((f) => {
            const breakdown = f.cards
              .map((c) => `${esc(c.card.nickname)} (${c.card.type}): ${formatINR(c.owed)}`)
              .join(' • ');
            return `
              <div class="card">
                <div class="row-between">
                  <div>
                    <strong>${esc(f.friendName)}</strong>
                    <div class="muted">${breakdown}</div>
                  </div>
                  <strong style="font-size:1.15rem; color:${f.amountOwed > 0 ? 'var(--danger)' : 'var(--success)'};">
                    ${formatINR(f.amountOwed)}
                  </strong>
                </div>
              </div>
            `;
          })
          .join('');

  // Monthly History
  const history = computeMonthlyHistory(state, {
    monthKey: state.filters.historyMonth,
    cardId: state.filters.historyCardId,
    owner: state.filters.historyOwner
  });
  const cardMap = getCardMap();
  const owners = getUniqueOwners();

  const historyItems = [
    ...history.purchases.map((p) => ({ kind: 'purchase', date: p.date, item: p })),
    ...history.payments.map((p) => ({ kind: 'payment', date: p.date, item: p }))
  ].sort((a, b) => b.date.localeCompare(a.date));

  const historyListHTML =
    historyItems.length === 0
      ? `<div class="empty-state">No transactions for this filter.</div>`
      : historyItems
          .map(({ kind, item }) => {
            const card = cardMap.get(item.cardId);
            const cardLabel = card ? `${card.nickname} (${normalizeOwner(card.owner)})` : 'Unknown Card';
            if (kind === 'purchase') {
              return `
                <div class="card">
                  <div class="row-between">
                    <div>
                      <span class="pill pill-neutral">Purchase</span>
                      <strong style="margin-left:6px;">${esc(item.whatFor)}</strong>
                      <div class="muted">${formatDateDDMMYYYY(item.date)} • ${esc(cardLabel)} • For: ${esc(item.whoFor || 'Me')}</div>
                    </div>
                    <strong>${formatINR(item.amount)}</strong>
                  </div>
                </div>
              `;
            }
            return `
              <div class="card">
                <div class="row-between">
                  <div>
                    <span class="pill pill-success">Payment</span>
                    <strong style="margin-left:6px;">${esc(item.method || 'Payment')}</strong>
                    <div class="muted">${formatDateDDMMYYYY(item.date)} • ${esc(cardLabel)}</div>
                  </div>
                  <strong style="color:var(--success);">−${formatINR(item.amount)}</strong>
                </div>
              </div>
            `;
          })
          .join('');

  container.innerHTML = `
    <div class="summary-grid">
      <div class="summary-tile">
        <div class="summary-label">Spent This Month</div>
        <div class="summary-value">${formatINR(summary.spentThisMonth)}</div>
      </div>
      <div class="summary-tile">
        <div class="summary-label">Total Balance to Pay</div>
        <div class="summary-value ${summary.totalBalanceToPay > 0 ? 'danger' : ''}">${formatINR(summary.totalBalanceToPay)}</div>
      </div>
    </div>

    <div class="quick-actions">
      <button type="button" class="btn btn-primary" data-action="open-purchase-modal">+ Add Purchase</button>
      <button type="button" class="btn btn-secondary" data-action="open-payment-modal">+ Record Payment</button>
    </div>

    <div class="section-header">
      <h2 class="section-title">Upcoming &amp; Overdue Dues</h2>
      <span class="muted">Sorted by date</span>
    </div>
    <div class="stack">${duesHTML}</div>

    <div class="section-header">
      <h2 class="section-title">Amount Owed per Friend</h2>
    </div>
    <div class="stack">${friendsHTML}</div>

    <div class="section-header">
      <h2 class="section-title">Monthly History</h2>
    </div>
    <div class="filter-bar">
      <input type="month" id="filter-history-month" value="${esc(state.filters.historyMonth)}" aria-label="Filter by month" />
      <select id="filter-history-card" aria-label="Filter by card">
        <option value="all">All Cards</option>
        ${state.cards.map((c) => `<option value="${esc(c.id)}" ${state.filters.historyCardId === c.id ? 'selected' : ''}>${esc(c.nickname)}</option>`).join('')}
      </select>
      <select id="filter-history-owner" aria-label="Filter by owner">
        <option value="all">All Owners</option>
        ${owners.map((o) => `<option value="${esc(o)}" ${state.filters.historyOwner === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
      </select>
    </div>
    <div class="card" style="margin-bottom:12px;">
      <div class="row-between">
        <span class="muted">Filtered Spent: <strong>${formatINR(history.totalSpent)}</strong></span>
        <span class="muted">Filtered Paid: <strong style="color:var(--success);">${formatINR(history.totalPaid)}</strong></span>
      </div>
    </div>
    <div class="stack">${historyListHTML}</div>
  `;

  container.querySelector('#filter-history-month').addEventListener('change', (e) => {
    state.filters.historyMonth = e.target.value;
    renderDashboard();
  });
  container.querySelector('#filter-history-card').addEventListener('change', (e) => {
    state.filters.historyCardId = e.target.value;
    renderDashboard();
  });
  container.querySelector('#filter-history-owner').addEventListener('change', (e) => {
    state.filters.historyOwner = e.target.value;
    renderDashboard();
  });
}

// ---------- TAB 2: CARDS ----------

function renderCards() {
  const container = document.getElementById('tab-cards');
  const today = todayISO();

  const cardsHTML =
    state.cards.length === 0
      ? `<div class="empty-state">No cards yet. Tap "+ Add Card" to add your credit or debit cards.</div>`
      : state.cards
          .map((card) => {
            const ledger = computeCardLedger(card, state.purchases, state.payments, state.statements, today);
            const revealed = state.revealedCardIds.has(card.id);
            const digitsDisplay = formatCardDigits(card.digits, !revealed);
            const ownerLabel = normalizeOwner(card.owner);

            return `
              <div class="card">
                <div class="row-between">
                  <div>
                    <strong style="font-size:1.08rem;">${esc(card.nickname)}</strong>
                    <div class="muted">${esc(card.bank)} • Owner: <strong>${esc(ownerLabel)}</strong></div>
                  </div>
                  <span class="pill ${card.type === 'credit' ? 'pill-primary' : 'pill-neutral'}">
                    ${card.type === 'credit' ? 'Credit' : 'Debit'}
                  </span>
                </div>

                <div class="card-digits-row">
                  <span>${esc(digitsDisplay)}</span>
                  <button type="button" class="btn btn-sm btn-outline" data-action="toggle-digits" data-card-id="${esc(card.id)}">
                    ${revealed ? 'Hide' : 'Show'}
                  </button>
                </div>

                ${
                  card.type === 'credit'
                    ? `
                      <div class="muted">
                        Limit: <strong>${formatINR(card.creditLimit || 0)}</strong> •
                        Stmt Day: <strong>${esc(card.statementDay)}</strong> •
                        Due Day: <strong>${esc(card.dueDay)}</strong>
                      </div>
                      <div class="muted" style="margin-top:4px;">
                        Current Balance: <strong style="color:${ledger.currentBalance > 0 ? 'var(--danger)' : 'var(--success)'};">${formatINR(ledger.currentBalance)}</strong>
                      </div>
                    `
                    : `
                      <div class="muted">No due date (Debit card)</div>
                      ${
                        !isMe(card.owner)
                          ? `<div class="muted" style="margin-top:4px;">Owed to ${esc(ownerLabel)}: <strong style="color:var(--danger);">${formatINR(ledger.owedToFriend)}</strong></div>`
                          : `<div class="muted" style="margin-top:4px;">Total Spent: <strong>${formatINR(ledger.totalSpent)}</strong></div>`
                      }
                    `
                }

                ${
                  card.passwordNote
                    ? `<div class="muted" style="margin-top:6px;">🔑 Password saved in: <strong>${esc(card.passwordNote)}</strong></div>`
                    : ''
                }

                <div class="row-wrap" style="margin-top:12px;">
                  <button type="button" class="btn btn-sm btn-secondary" data-action="edit-card" data-card-id="${esc(card.id)}">Edit</button>
                  <button type="button" class="btn btn-sm btn-danger" data-action="delete-card" data-card-id="${esc(card.id)}">Delete</button>
                </div>
              </div>
            `;
          })
          .join('');

  container.innerHTML = `
    <div style="margin-bottom:14px;">
      <button type="button" class="btn btn-primary btn-block" data-action="open-card-modal">+ Add Card</button>
    </div>
    <div class="stack">${cardsHTML}</div>
  `;
}

// ---------- TAB 3: PURCHASES ----------

function renderPurchases() {
  const container = document.getElementById('tab-purchases');
  const cardMap = getCardMap();
  const search = state.filters.purchaseSearch.trim().toLowerCase();

  const filtered = state.purchases
    .filter((p) => {
      if (state.filters.purchaseCardId !== 'all' && p.cardId !== state.filters.purchaseCardId) return false;
      if (search) {
        const hay = `${p.whatFor} ${p.whoFor} ${p.notes}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    })
    .sort((a, b) => b.date.localeCompare(a.date));

  const listHTML =
    filtered.length === 0
      ? `<div class="empty-state">No purchases recorded yet.</div>`
      : filtered
          .map((p) => {
            const card = cardMap.get(p.cardId);
            const cycleInfo =
              card && card.type === 'credit'
                ? `Bill: ${formatMonthLabel(getCycleKeyForDate(p.date, card.statementDay))}`
                : 'Debit (No due date)';
            return `
              <div class="card">
                <div class="row-between">
                  <div>
                    <strong>${esc(p.whatFor)}</strong>
                    <div class="muted">${formatDateDDMMYYYY(p.date)} • ${esc(card ? card.nickname : 'Unknown')} • For: ${esc(p.whoFor || 'Me')}</div>
                    <div class="muted">${esc(cycleInfo)}</div>
                    ${p.notes ? `<div class="muted">Note: ${esc(p.notes)}</div>` : ''}
                  </div>
                  <strong style="font-size:1.1rem;">${formatINR(p.amount)}</strong>
                </div>
                <div class="row-wrap" style="margin-top:10px;">
                  <button type="button" class="btn btn-sm btn-secondary" data-action="edit-purchase" data-id="${esc(p.id)}">Edit</button>
                  <button type="button" class="btn btn-sm btn-danger" data-action="delete-purchase" data-id="${esc(p.id)}">Delete</button>
                </div>
              </div>
            `;
          })
          .join('');

  container.innerHTML = `
    <div style="margin-bottom:12px;">
      <button type="button" class="btn btn-primary btn-block" data-action="open-purchase-modal">+ Add Purchase</button>
    </div>
    <div class="filter-bar">
      <select id="filter-purchase-card" aria-label="Filter purchases by card">
        <option value="all">All Cards</option>
        ${state.cards.map((c) => `<option value="${esc(c.id)}" ${state.filters.purchaseCardId === c.id ? 'selected' : ''}>${esc(c.nickname)}</option>`).join('')}
      </select>
      <input type="search" id="filter-purchase-search" placeholder="Search item, person, notes..." value="${esc(state.filters.purchaseSearch)}" />
    </div>
    <div class="stack">${listHTML}</div>
  `;

  container.querySelector('#filter-purchase-card').addEventListener('change', (e) => {
    state.filters.purchaseCardId = e.target.value;
    renderPurchases();
  });
  container.querySelector('#filter-purchase-search').addEventListener('input', (e) => {
    state.filters.purchaseSearch = e.target.value;
    renderPurchases();
  });
}

// ---------- TAB 4: BILLS & PAYMENTS ----------

function renderPayments() {
  const container = document.getElementById('tab-payments');
  const today = todayISO();
  const cardMap = getCardMap();

  const creditCards = state.cards.filter((c) => c.type === 'credit');
  const selectedCardId =
    state.filters.paymentCardId !== 'all' && cardMap.has(state.filters.paymentCardId)
      ? state.filters.paymentCardId
      : creditCards[0]?.id || 'all';

  let billsHTML = '';
  if (creditCards.length === 0) {
    billsHTML = `<div class="empty-state">Add a credit card to track monthly bills and statements.</div>`;
  } else {
    const targetCard = cardMap.get(selectedCardId) || creditCards[0];
    const ledger = computeCardLedger(targetCard, state.purchases, state.payments, state.statements, today);
    const cyclesDesc = [...ledger.cycles].reverse();

    if (cyclesDesc.length === 0) {
      billsHTML = `<div class="empty-state">No bills yet for ${esc(targetCard.nickname)}. Add a purchase or enter a statement.</div>`;
    } else {
      billsHTML = cyclesDesc
        .map((cy) => {
          const statusLabels = {
            paid: ['Paid', 'pill-success'],
            overdue: ['Overdue', 'pill-danger'],
            'due-soon': ['Due Soon', 'pill-warn'],
            upcoming: ['Billed', 'pill-primary'],
            unbilled: ['Current Cycle', 'pill-neutral'],
            'rolled-over': ['Carried Forward', 'pill-neutral'],
            empty: ['No Activity', 'pill-neutral']
          };
          const [label, pillCls] = statusLabels[cy.status] || ['Open', 'pill-neutral'];

          return `
            <div class="card">
              <div class="row-between">
                <div>
                  <strong>${esc(formatMonthLabel(cy.cycleKey))} Bill</strong>
                  <div class="muted">Stmt: ${formatDateDDMMYYYY(cy.statementDateISO)} • Due: ${formatDateDDMMYYYY(cy.dueDateISO)}</div>
                </div>
                <span class="pill ${pillCls}">${label}</span>
              </div>
              <div style="margin-top:10px; font-size:0.92rem;">
                <div class="row-between"><span>Previous Unpaid Carried Forward:</span><strong>${formatINR(cy.carryForwardIn)}</strong></div>
                <div class="row-between"><span>Purchases in Cycle:</span><strong>${formatINR(cy.purchasesTotal)}</strong></div>
                <div class="row-between">
                  <span>Billed Amount ${cy.hasActualStatement ? '(Actual Statement)' : '(Calculated)'}:</span>
                  <strong>${formatINR(cy.billedAmount)}</strong>
                </div>
                ${cy.interestAndCharges > 0 ? `<div class="row-between muted"><span>Interest &amp; Charges:</span><span>${formatINR(cy.interestAndCharges)}</span></div>` : ''}
                ${cy.minimumDue > 0 ? `<div class="row-between muted"><span>Minimum Due:</span><span>${formatINR(cy.minimumDue)}</span></div>` : ''}
                <div class="row-between"><span>Paid (${cy.payments.length} payment${cy.payments.length === 1 ? '' : 's'}):</span><strong style="color:var(--success);">−${formatINR(cy.paidAmount)}</strong></div>
                <div class="row-between" style="border-top:1px solid #e2e8f0; padding-top:6px; margin-top:6px;">
                  <strong>Remaining Balance:</strong>
                  <strong style="font-size:1.08rem; color:${cy.balance > 0 ? 'var(--danger)' : 'var(--success)'};">${formatINR(cy.balance)}</strong>
                </div>
              </div>
              <div class="row-wrap" style="margin-top:12px;">
                <button type="button" class="btn btn-sm btn-primary" data-action="quick-pay" data-card-id="${esc(targetCard.id)}" data-cycle-key="${esc(cy.cycleKey)}">+ Pay Bill</button>
                <button type="button" class="btn btn-sm btn-outline" data-action="edit-statement" data-card-id="${esc(targetCard.id)}" data-cycle-key="${esc(cy.cycleKey)}">Enter Statement</button>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  const sortedPayments = [...state.payments].sort((a, b) => b.date.localeCompare(a.date));
  const paymentsHTML =
    sortedPayments.length === 0
      ? `<div class="empty-state">No payments recorded yet.</div>`
      : sortedPayments
          .map((pay) => {
            const card = cardMap.get(pay.cardId);
            return `
              <div class="card">
                <div class="row-between">
                  <div>
                    <strong>${esc(card ? card.nickname : 'Unknown')}</strong>
                    <div class="muted">${formatDateDDMMYYYY(pay.date)} • ${esc(pay.method)}${pay.cycleKey ? ` • Bill: ${esc(formatMonthLabel(pay.cycleKey))}` : ''}</div>
                    ${pay.notes ? `<div class="muted">Note: ${esc(pay.notes)}</div>` : ''}
                  </div>
                  <strong style="color:var(--success); font-size:1.1rem;">${formatINR(pay.amount)}</strong>
                </div>
                <div class="row-wrap" style="margin-top:10px;">
                  <button type="button" class="btn btn-sm btn-secondary" data-action="edit-payment" data-id="${esc(pay.id)}">Edit</button>
                  <button type="button" class="btn btn-sm btn-danger" data-action="delete-payment" data-id="${esc(pay.id)}">Delete</button>
                </div>
              </div>
            `;
          })
          .join('');

  container.innerHTML = `
    <div style="margin-bottom:14px;">
      <button type="button" class="btn btn-primary btn-block" data-action="open-payment-modal">+ Record Payment</button>
    </div>

    <div class="section-header">
      <h2 class="section-title">Monthly Bills &amp; Statements</h2>
    </div>
    ${
      creditCards.length > 0
        ? `<div class="form-group">
            <select id="select-bill-card" aria-label="Select credit card for bills">
              ${creditCards.map((c) => `<option value="${esc(c.id)}" ${selectedCardId === c.id ? 'selected' : ''}>${esc(c.nickname)} (${esc(normalizeOwner(c.owner))})</option>`).join('')}
            </select>
          </div>`
        : ''
    }
    <div class="stack">${billsHTML}</div>

    <div class="section-header">
      <h2 class="section-title">Payment History</h2>
    </div>
    <div class="stack">${paymentsHTML}</div>
  `;

  const sel = container.querySelector('#select-bill-card');
  if (sel) {
    sel.addEventListener('change', (e) => {
      state.filters.paymentCardId = e.target.value;
      renderPayments();
    });
  }
}

// ---------- TAB 5: BACKUP & SETTINGS ----------

async function renderSettings() {
  const container = document.getElementById('tab-settings');
  const lastBackupAt = await getMeta('lastBackupAt', null);
  const lastBackupText = lastBackupAt
    ? `${formatDateDDMMYYYY(lastBackupAt.slice(0, 10))}`
    : 'Never';

  container.innerHTML = `
    <div class="stack">
      <div class="card">
        <h2 class="section-title" style="margin-bottom:6px;">Encrypted Backup</h2>
        <p class="muted" style="margin-top:0;">Last backup: <strong>${esc(lastBackupText)}</strong> (Recommended monthly)</p>
        <div class="form-group">
          <label for="backup-password">Backup Password (min 4 chars)</label>
          <input type="password" id="backup-password" placeholder="Enter password to encrypt / decrypt" />
        </div>
        <div class="stack">
          <button type="button" class="btn btn-primary btn-block" id="btn-export-encrypted">🔒 Download Encrypted Backup</button>
          <label class="btn btn-outline btn-block" style="cursor:pointer;">
            📂 Restore Encrypted Backup
            <input type="file" id="input-restore-encrypted" accept=".mctbackup,.json" class="hidden" />
          </label>
        </div>
      </div>

      <div class="card">
        <h2 class="section-title" style="margin-bottom:6px;">Export to Excel</h2>
        <p class="muted" style="margin-top:0;">Downloads a multi-sheet .xlsx workbook (Summary, Cards, Purchases, Payments, Statements).</p>
        <button type="button" class="btn btn-secondary btn-block" id="btn-export-xlsx">📊 Export to Excel (.xlsx)</button>
      </div>

      <div class="card">
        <h2 class="section-title" style="margin-bottom:10px;">App Lock (6-Digit PIN)</h2>
        <div class="stack">
          <button type="button" class="btn btn-outline btn-block" id="btn-change-pin">Change 6-Digit PIN</button>
          <button type="button" class="btn btn-secondary btn-block" id="btn-settings-lock">🔒 Lock App Now</button>
        </div>
      </div>

      <div class="card">
        <h2 class="section-title" style="margin-bottom:6px;">Test &amp; Data Management</h2>
        <p class="muted" style="margin-top:0;">Load sample Indian cards, partial payments, and a friend's debit card to try out the tracker.</p>
        <div class="stack">
          <button type="button" class="btn btn-outline btn-block" id="btn-load-sample">Load Sample Data</button>
          <button type="button" class="btn btn-danger btn-block" id="btn-clear-all">Clear All Data</button>
        </div>
      </div>
    </div>
  `;

  container.querySelector('#btn-export-encrypted').addEventListener('click', handleExportEncrypted);
  container.querySelector('#input-restore-encrypted').addEventListener('change', handleRestoreEncrypted);
  container.querySelector('#btn-export-xlsx').addEventListener('click', handleExportXLSX);
  container.querySelector('#btn-change-pin').addEventListener('click', () => showPinScreen('change-1'));
  container.querySelector('#btn-settings-lock').addEventListener('click', () => showPinScreen('unlock'));
  container.querySelector('#btn-load-sample').addEventListener('click', handleLoadSampleData);
  container.querySelector('#btn-clear-all').addEventListener('click', handleClearAllData);
}

// ---------- Modals: Card, Purchase, Payment, Statement ----------

function openCardModal(existingCard = null) {
  const isEdit = Boolean(existingCard);
  const c = existingCard || {
    nickname: '',
    bank: '',
    type: 'credit',
    owner: 'Me',
    digits: '',
    creditLimit: '',
    statementDay: 15,
    dueDay: 5,
    passwordNote: ''
  };

  openModal(
    isEdit ? 'Edit Card' : 'Add Card',
    `
    <form id="form-card">
      <div class="form-group">
        <label for="card-nickname">Card Nickname</label>
        <input id="card-nickname" required value="${esc(c.nickname)}" placeholder="e.g. HDFC Millennia" />
      </div>
      <div class="form-row-2">
        <div class="form-group">
          <label for="card-bank">Bank</label>
          <input id="card-bank" required value="${esc(c.bank)}" placeholder="e.g. HDFC" />
        </div>
        <div class="form-group">
          <label for="card-type">Type</label>
          <select id="card-type">
            <option value="credit" ${c.type === 'credit' ? 'selected' : ''}>Credit Card</option>
            <option value="debit" ${c.type === 'debit' ? 'selected' : ''}>Debit Card</option>
          </select>
        </div>
      </div>
      <div class="form-group">
        <label for="card-owner">Owner ("Me" or friend's name)</label>
        <input id="card-owner" required value="${esc(c.owner)}" placeholder="Me or Rahul" />
      </div>
      <div class="form-group">
        <label for="card-digits">All Card Digits</label>
        <input id="card-digits" inputmode="numeric" required value="${esc(c.digits)}" placeholder="16 digits (stored locally only)" />
      </div>
      <div id="credit-only-fields" class="${c.type === 'debit' ? 'hidden' : ''}">
        <div class="form-group">
          <label for="card-limit">Credit Limit (₹)</label>
          <input id="card-limit" type="number" min="0" step="1" value="${esc(c.creditLimit)}" placeholder="e.g. 150000" />
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label for="card-stmt-day">Statement Date (Day 1–31)</label>
            <input id="card-stmt-day" type="number" min="1" max="31" value="${esc(c.statementDay || 15)}" />
          </div>
          <div class="form-group">
            <label for="card-due-day">Due Date (Day 1–31)</label>
            <input id="card-due-day" type="number" min="1" max="31" value="${esc(c.dueDay || 5)}" />
          </div>
        </div>
      </div>
      <div class="form-group">
        <label for="card-pwd-note">Password Saved In (Note)</label>
        <input id="card-pwd-note" value="${esc(c.passwordNote || '')}" placeholder="e.g. Bitwarden / Diary" />
      </div>
      <button type="submit" class="btn btn-primary btn-block">${isEdit ? 'Save Changes' : 'Save Card'}</button>
    </form>
  `,
    (body) => {
      const typeSel = body.querySelector('#card-type');
      const creditFields = body.querySelector('#credit-only-fields');
      typeSel.addEventListener('change', () => {
        creditFields.classList.toggle('hidden', typeSel.value === 'debit');
      });

      body.querySelector('#form-card').addEventListener('submit', async (e) => {
        e.preventDefault();
        const type = typeSel.value;
        const cardObj = {
          id: existingCard ? existingCard.id : generateId('card'),
          nickname: body.querySelector('#card-nickname').value.trim(),
          bank: body.querySelector('#card-bank').value.trim(),
          type,
          owner: normalizeOwner(body.querySelector('#card-owner').value),
          digits: body.querySelector('#card-digits').value.replace(/\s+/g, ''),
          creditLimit: type === 'credit' ? Number(body.querySelector('#card-limit').value) || 0 : 0,
          statementDay: type === 'credit' ? Number(body.querySelector('#card-stmt-day').value) || 15 : null,
          dueDay: type === 'credit' ? Number(body.querySelector('#card-due-day').value) || 5 : null,
          passwordNote: body.querySelector('#card-pwd-note').value.trim()
        };
        await putItem('cards', cardObj);
        state.cards = (await loadAllData()).cards;
        closeModal();
        renderAll();
        showToast(isEdit ? 'Card updated' : 'Card added');
      });
    }
  );
}

function openPurchaseModal(existingPurchase = null) {
  if (state.cards.length === 0) {
    showToast('Please add a card first');
    switchTab('cards');
    return;
  }
  const isEdit = Boolean(existingPurchase);
  const p = existingPurchase || {
    cardId: state.cards[0].id,
    date: todayISO(),
    amount: '',
    whatFor: '',
    whoFor: 'Me',
    notes: ''
  };

  openModal(
    isEdit ? 'Edit Purchase' : 'Add Purchase',
    `
    <form id="form-purchase">
      <div class="form-group">
        <label for="pur-card">Card</label>
        <select id="pur-card" required>
          ${state.cards.map((c) => `<option value="${esc(c.id)}" ${p.cardId === c.id ? 'selected' : ''}>${esc(c.nickname)} (${esc(normalizeOwner(c.owner))})</option>`).join('')}
        </select>
      </div>
      <div class="form-row-2">
        <div class="form-group">
          <label for="pur-date">Date</label>
          <input id="pur-date" type="date" required value="${esc(p.date)}" />
        </div>
        <div class="form-group">
          <label for="pur-amount">Amount (₹)</label>
          <input id="pur-amount" type="number" min="0.01" step="0.01" required value="${esc(p.amount)}" placeholder="0" />
        </div>
      </div>
      <div class="form-group">
        <label for="pur-what">What was it for?</label>
        <input id="pur-what" required value="${esc(p.whatFor)}" placeholder="e.g. Groceries, Flight, Fuel" />
      </div>
      <div class="form-group">
        <label for="pur-who">Who was it for?</label>
        <input id="pur-who" required value="${esc(p.whoFor)}" placeholder="Me or friend's name" />
      </div>
      <div class="form-group">
        <label for="pur-notes">Notes (Optional)</label>
        <textarea id="pur-notes" placeholder="Any extra details">${esc(p.notes || '')}</textarea>
      </div>
      <button type="submit" class="btn btn-primary btn-block">${isEdit ? 'Save Purchase' : 'Add Purchase'}</button>
    </form>
  `,
    (body) => {
      body.querySelector('#form-purchase').addEventListener('submit', async (e) => {
        e.preventDefault();
        const purchaseObj = {
          id: existingPurchase ? existingPurchase.id : generateId('pur'),
          cardId: body.querySelector('#pur-card').value,
          date: body.querySelector('#pur-date').value,
          amount: Number(body.querySelector('#pur-amount').value),
          whatFor: body.querySelector('#pur-what').value.trim(),
          whoFor: body.querySelector('#pur-who').value.trim() || 'Me',
          notes: body.querySelector('#pur-notes').value.trim()
        };
        await putItem('purchases', purchaseObj);
        state.purchases = (await loadAllData()).purchases;
        closeModal();
        renderAll();
        showToast(isEdit ? 'Purchase updated' : 'Purchase added');
      });
    }
  );
}

function openPaymentModal({ existingPayment = null, presetCardId = null, presetCycleKey = null } = {}) {
  if (state.cards.length === 0) {
    showToast('Please add a card first');
    switchTab('cards');
    return;
  }
  const isEdit = Boolean(existingPayment);
  const pay = existingPayment || {
    cardId: presetCardId || state.cards[0].id,
    date: todayISO(),
    amount: '',
    method: 'UPI',
    cycleKey: presetCycleKey || '',
    notes: ''
  };

  const methods = ['UPI', 'NEFT', 'IMPS', 'NetBanking', 'Auto-Debit', 'Cash', 'Other'];

  openModal(
    isEdit ? 'Edit Payment' : 'Record Payment',
    `
    <form id="form-payment">
      <div class="form-group">
        <label for="pay-card">Card</label>
        <select id="pay-card" required>
          ${state.cards.map((c) => `<option value="${esc(c.id)}" ${pay.cardId === c.id ? 'selected' : ''}>${esc(c.nickname)} (${esc(c.type)} • ${esc(normalizeOwner(c.owner))})</option>`).join('')}
        </select>
      </div>
      <div id="pay-cycle-group" class="form-group">
        <label for="pay-cycle">Apply to Monthly Bill (Credit Card)</label>
        <select id="pay-cycle"></select>
      </div>
      <div class="form-row-2">
        <div class="form-group">
          <label for="pay-date">Date</label>
          <input id="pay-date" type="date" required value="${esc(pay.date)}" />
        </div>
        <div class="form-group">
          <label for="pay-amount">Amount (₹)</label>
          <input id="pay-amount" type="number" min="0.01" step="0.01" required value="${esc(pay.amount)}" placeholder="Partial or full" />
        </div>
      </div>
      <div class="form-group">
        <label for="pay-method">Payment Method</label>
        <select id="pay-method">
          ${methods.map((m) => `<option value="${esc(m)}" ${pay.method === m ? 'selected' : ''}>${esc(m)}</option>`).join('')}
        </select>
      </div>
      <div class="form-group">
        <label for="pay-notes">Notes (Optional)</label>
        <textarea id="pay-notes" placeholder="e.g. Part payment 1 of 2">${esc(pay.notes || '')}</textarea>
      </div>
      <button type="submit" class="btn btn-primary btn-block">${isEdit ? 'Save Payment' : 'Record Payment'}</button>
    </form>
  `,
    (body) => {
      const cardSel = body.querySelector('#pay-card');
      const cycleGroup = body.querySelector('#pay-cycle-group');
      const cycleSel = body.querySelector('#pay-cycle');
      const dateInput = body.querySelector('#pay-date');

      const refreshCycles = () => {
        const card = state.cards.find((c) => c.id === cardSel.value);
        if (!card || card.type === 'debit') {
          cycleGroup.classList.add('hidden');
          cycleSel.innerHTML = '';
          return;
        }
        cycleGroup.classList.remove('hidden');
        const ledger = computeCardLedger(card, state.purchases, state.payments, state.statements, todayISO());
        const keys = new Set(ledger.cycles.map((c) => c.cycleKey));
        const dateCycle = getCycleKeyForDate(dateInput.value || todayISO(), card.statementDay);
        if (dateCycle) keys.add(dateCycle);
        if (pay.cycleKey) keys.add(pay.cycleKey);
        const sorted = Array.from(keys).sort().reverse();
        const defaultKey = pay.cycleKey || ledger.activeDueCycle?.cycleKey || dateCycle || sorted[0];

        cycleSel.innerHTML = sorted
          .map((k) => {
            const found = ledger.cycles.find((c) => c.cycleKey === k);
            const balHint = found ? ` (Bal: ${formatINR(found.balance)})` : '';
            return `<option value="${esc(k)}" ${k === defaultKey ? 'selected' : ''}>${esc(formatMonthLabel(k))}${esc(balHint)}</option>`;
          })
          .join('');
      };

      cardSel.addEventListener('change', refreshCycles);
      dateInput.addEventListener('change', refreshCycles);
      refreshCycles();

      body.querySelector('#form-payment').addEventListener('submit', async (e) => {
        e.preventDefault();
        const card = state.cards.find((c) => c.id === cardSel.value);
        const paymentObj = {
          id: existingPayment ? existingPayment.id : generateId('pay'),
          cardId: cardSel.value,
          date: dateInput.value,
          amount: Number(body.querySelector('#pay-amount').value),
          method: body.querySelector('#pay-method').value,
          cycleKey: card && card.type === 'credit' ? cycleSel.value : '',
          notes: body.querySelector('#pay-notes').value.trim()
        };
        await putItem('payments', paymentObj);
        state.payments = (await loadAllData()).payments;
        closeModal();
        renderAll();
        showToast(isEdit ? 'Payment updated' : 'Payment recorded');
      });
    }
  );
}

function openStatementModal(cardId, cycleKey) {
  const card = state.cards.find((c) => c.id === cardId);
  if (!card) return;
  const existing = state.statements.find((s) => s.cardId === cardId && s.cycleKey === cycleKey);
  const ledger = computeCardLedger(card, state.purchases, state.payments, state.statements, todayISO());
  const cy = ledger.cycles.find((c) => c.cycleKey === cycleKey);

  openModal(
    `Statement: ${card.nickname}`,
    `
    <p class="muted" style="margin-top:0;">
      Bill Month: <strong>${esc(formatMonthLabel(cycleKey))}</strong><br/>
      Calculated from purchases + carry-forward: <strong>${formatINR(cy ? cy.calculatedBilled : 0)}</strong>
    </p>
    <form id="form-statement">
      <div class="form-group">
        <label for="stmt-actual">Actual Statement Amount (₹)</label>
        <input id="stmt-actual" type="number" min="0" step="0.01" required value="${esc(existing?.actualAmount ?? (cy ? cy.calculatedBilled : ''))}" />
      </div>
      <div class="form-row-2">
        <div class="form-group">
          <label for="stmt-min">Minimum Due (₹)</label>
          <input id="stmt-min" type="number" min="0" step="0.01" value="${esc(existing?.minimumDue ?? '')}" placeholder="0" />
        </div>
        <div class="form-group">
          <label for="stmt-interest">Interest &amp; Charges (₹)</label>
          <input id="stmt-interest" type="number" min="0" step="0.01" value="${esc(existing?.interestAndCharges ?? '')}" placeholder="0" />
        </div>
      </div>
      <div class="form-group">
        <label for="stmt-notes">Notes (Optional)</label>
        <textarea id="stmt-notes" placeholder="e.g. Includes late fee / GST">${esc(existing?.notes ?? '')}</textarea>
      </div>
      <button type="submit" class="btn btn-primary btn-block">Save Statement</button>
    </form>
  `,
    (body) => {
      body.querySelector('#form-statement').addEventListener('submit', async (e) => {
        e.preventDefault();
        const stmtObj = {
          id: existing ? existing.id : `${cardId}__${cycleKey}`,
          cardId,
          cycleKey,
          actualAmount: Number(body.querySelector('#stmt-actual').value),
          minimumDue: Number(body.querySelector('#stmt-min').value) || 0,
          interestAndCharges: Number(body.querySelector('#stmt-interest').value) || 0,
          notes: body.querySelector('#stmt-notes').value.trim()
        };
        await putItem('statements', stmtObj);
        state.statements = (await loadAllData()).statements;
        closeModal();
        renderAll();
        showToast('Statement saved');
      });
    }
  );
}

// ---------- Backup, Restore, Excel & Sample Data ----------

async function handleExportEncrypted() {
  const password = document.getElementById('backup-password').value;
  if (!password || password.length < 4) {
    showToast('Enter a password (at least 4 characters)');
    return;
  }
  try {
    const payload = {
      cards: state.cards,
      purchases: state.purchases,
      payments: state.payments,
      statements: state.statements
    };
    const envelope = await encryptBackup(payload, password);
    const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' });
    downloadBlob(blob, `my-card-tracker-${todayISO()}.mctbackup`);
    await setMeta('lastBackupAt', new Date().toISOString());
    await setMeta('backupSnoozeUntil', 0);
    checkBackupReminder();
    renderSettings();
    showToast('Encrypted backup downloaded');
  } catch (err) {
    showToast(err.message || 'Backup failed');
  }
}

async function handleRestoreEncrypted(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;

  const password = document.getElementById('backup-password').value;
  if (!password) {
    showToast('Enter the backup password first');
    return;
  }

  try {
    const text = await file.text();
    const envelope = JSON.parse(text);
    const restored = await decryptBackup(envelope, password);
    await replaceAllData(restored);
    const fresh = await loadAllData();
    state.cards = fresh.cards;
    state.purchases = fresh.purchases;
    state.payments = fresh.payments;
    state.statements = fresh.statements;
    renderAll();
    showToast('Backup restored successfully');
  } catch (err) {
    showToast(err.message || 'Restore failed');
  }
}

function handleExportXLSX() {
  const today = todayISO();
  const summary = computeDashboardSummary(state, today);
  const cardMap = getCardMap();

  const summaryRows = [
    ['My Card Tracker - Summary', formatDateDDMMYYYY(today)],
    ['Spent This Month (INR)', summary.spentThisMonth],
    ['Total Balance to Pay (INR)', summary.totalBalanceToPay],
    [],
    ['Friend', 'Amount Owed (INR)'],
    ...summary.owedPerFriend.map((f) => [f.friendName, f.amountOwed]),
    [],
    ['Upcoming & Overdue Dues', 'Owner', 'Due Date', 'Billed', 'Paid', 'Balance'],
    ...summary.dues.map((d) => [
      d.card.nickname,
      normalizeOwner(d.card.owner),
      formatDateDDMMYYYY(d.cycle.dueDateISO),
      d.cycle.billedAmount,
      d.cycle.paidAmount,
      d.cycle.balance
    ])
  ];

  const cardsRows = [
    ['Nickname', 'Bank', 'Type', 'Owner', 'Digits', 'Credit Limit', 'Statement Day', 'Due Day', 'Password Saved In'],
    ...state.cards.map((c) => [
      c.nickname,
      c.bank,
      c.type,
      normalizeOwner(c.owner),
      c.digits,
      c.creditLimit || 0,
      c.statementDay || '',
      c.dueDay || '',
      c.passwordNote || ''
    ])
  ];

  const purchasesRows = [
    ['Date', 'Card', 'Owner', 'Amount (INR)', 'What For', 'Who For', 'Notes'],
    ...state.purchases.map((p) => {
      const card = cardMap.get(p.cardId);
      return [
        formatDateDDMMYYYY(p.date),
        card ? card.nickname : '',
        card ? normalizeOwner(card.owner) : '',
        Number(p.amount) || 0,
        p.whatFor,
        p.whoFor,
        p.notes || ''
      ];
    })
  ];

  const paymentsRows = [
    ['Date', 'Card', 'Bill Cycle', 'Amount (INR)', 'Method', 'Notes'],
    ...state.payments.map((p) => {
      const card = cardMap.get(p.cardId);
      return [
        formatDateDDMMYYYY(p.date),
        card ? card.nickname : '',
        p.cycleKey || '',
        Number(p.amount) || 0,
        p.method,
        p.notes || ''
      ];
    })
  ];

  const statementsRows = [
    ['Card', 'Bill Cycle', 'Actual Amount', 'Minimum Due', 'Interest & Charges', 'Notes'],
    ...state.statements.map((s) => {
      const card = cardMap.get(s.cardId);
      return [
        card ? card.nickname : '',
        s.cycleKey,
        Number(s.actualAmount) || 0,
        Number(s.minimumDue) || 0,
        Number(s.interestAndCharges) || 0,
        s.notes || ''
      ];
    })
  ];

  const blob = buildXLSXBlob([
    { name: 'Summary', rows: summaryRows },
    { name: 'Cards', rows: cardsRows },
    { name: 'Purchases', rows: purchasesRows },
    { name: 'Payments', rows: paymentsRows },
    { name: 'Statements', rows: statementsRows }
  ]);
  downloadBlob(blob, `my-card-tracker-${today}.xlsx`);
  showToast('Excel (.xlsx) exported');
}

async function handleLoadSampleData() {
  const sample = {
    cards: [
      {
        id: 'card_hdfc',
        nickname: 'HDFC Millennia',
        bank: 'HDFC Bank',
        type: 'credit',
        owner: 'Me',
        digits: '4532111122229876',
        creditLimit: 200000,
        statementDay: 15,
        dueDay: 5,
        passwordNote: 'Bitwarden'
      },
      {
        id: 'card_icici_friend',
        nickname: 'ICICI Amazon Pay',
        bank: 'ICICI Bank',
        type: 'credit',
        owner: 'Rahul',
        digits: '4375333344441122',
        creditLimit: 150000,
        statementDay: 18,
        dueDay: 4,
        passwordNote: 'Asked Rahul on WhatsApp'
      },
      {
        id: 'card_sbi_debit_friend',
        nickname: 'SBI Debit (Priya)',
        bank: 'SBI',
        type: 'debit',
        owner: 'Priya',
        digits: '6521555566667788',
        creditLimit: 0,
        statementDay: null,
        dueDay: null,
        passwordNote: 'In Priya phone'
      }
    ],
    purchases: [
      {
        id: 'pur_1',
        cardId: 'card_hdfc',
        date: '2026-12-10',
        amount: 12000,
        whatFor: 'Flight Tickets',
        whoFor: 'Me',
        notes: 'BLR to DEL'
      },
      {
        id: 'pur_2',
        cardId: 'card_hdfc',
        date: '2026-12-22',
        amount: 3500,
        whatFor: 'Groceries',
        whoFor: 'Me',
        notes: 'Next cycle purchase'
      },
      {
        id: 'pur_3',
        cardId: 'card_icici_friend',
        date: '2026-12-12',
        amount: 8400,
        whatFor: 'Electronics',
        whoFor: 'Me',
        notes: 'Monitor'
      },
      {
        id: 'pur_4',
        cardId: 'card_sbi_debit_friend',
        date: '2026-12-20',
        amount: 2500,
        whatFor: 'Dinner',
        whoFor: 'Me',
        notes: 'Paid using Priya debit card'
      }
    ],
    payments: [
      {
        id: 'pay_1',
        cardId: 'card_hdfc',
        date: '2026-12-20',
        amount: 5000,
        method: 'UPI',
        cycleKey: '2026-12',
        notes: 'Partial payment 1'
      },
      {
        id: 'pay_2',
        cardId: 'card_hdfc',
        date: '2026-12-28',
        amount: 2000,
        method: 'NEFT',
        cycleKey: '2026-12',
        notes: 'Partial payment 2'
      },
      {
        id: 'pay_3',
        cardId: 'card_sbi_debit_friend',
        date: '2026-12-25',
        amount: 1000,
        method: 'UPI',
        cycleKey: '',
        notes: 'Paid back part to Priya'
      }
    ],
    statements: [
      {
        id: 'card_hdfc__2026-12',
        cardId: 'card_hdfc',
        cycleKey: '2026-12',
        actualAmount: 12250,
        minimumDue: 1200,
        interestAndCharges: 250,
        notes: 'Includes ₹250 interest/fee'
      }
    ]
  };

  await replaceAllData(sample);
  const fresh = await loadAllData();
  state.cards = fresh.cards;
  state.purchases = fresh.purchases;
  state.payments = fresh.payments;
  state.statements = fresh.statements;
  switchTab('dashboard');
  showToast('Sample data loaded');
}

async function handleClearAllData() {
  if (!confirm('Delete ALL cards, purchases, payments, and statements from this device?')) return;
  await replaceAllData({ cards: [], purchases: [], payments: [], statements: [] });
  state.cards = [];
  state.purchases = [];
  state.payments = [];
  state.statements = [];
  renderAll();
  showToast('All data cleared');
}

// ---------- Global Event Delegation ----------

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  if (action === 'open-card-modal') {
    openCardModal();
  } else if (action === 'edit-card') {
    const card = state.cards.find((c) => c.id === btn.dataset.cardId);
    if (card) openCardModal(card);
  } else if (action === 'delete-card') {
    if (confirm('Delete this card and all its purchases, payments, and statements?')) {
      await deleteCardCascade(btn.dataset.cardId);
      const fresh = await loadAllData();
      state.cards = fresh.cards;
      state.purchases = fresh.purchases;
      state.payments = fresh.payments;
      state.statements = fresh.statements;
      renderAll();
      showToast('Card deleted');
    }
  } else if (action === 'toggle-digits') {
    const id = btn.dataset.cardId;
    if (state.revealedCardIds.has(id)) state.revealedCardIds.delete(id);
    else state.revealedCardIds.add(id);
    renderCards();
  } else if (action === 'open-purchase-modal') {
    openPurchaseModal();
  } else if (action === 'edit-purchase') {
    const pur = state.purchases.find((p) => p.id === btn.dataset.id);
    if (pur) openPurchaseModal(pur);
  } else if (action === 'delete-purchase') {
    if (confirm('Delete this purchase?')) {
      await deleteItem('purchases', btn.dataset.id);
      state.purchases = (await loadAllData()).purchases;
      renderAll();
      showToast('Purchase deleted');
    }
  } else if (action === 'open-payment-modal') {
    openPaymentModal();
  } else if (action === 'quick-pay') {
    openPaymentModal({
      presetCardId: btn.dataset.cardId,
      presetCycleKey: btn.dataset.cycleKey
    });
  } else if (action === 'edit-payment') {
    const pay = state.payments.find((p) => p.id === btn.dataset.id);
    if (pay) openPaymentModal({ existingPayment: pay });
  } else if (action === 'delete-payment') {
    if (confirm('Delete this payment?')) {
      await deleteItem('payments', btn.dataset.id);
      state.payments = (await loadAllData()).payments;
      renderAll();
      showToast('Payment deleted');
    }
  } else if (action === 'edit-statement') {
    openStatementModal(btn.dataset.cardId, btn.dataset.cycleKey);
  } else if (action === 'add-ics') {
    const card = state.cards.find((c) => c.id === btn.dataset.cardId);
    if (!card) return;
    const ledger = computeCardLedger(card, state.purchases, state.payments, state.statements, todayISO());
    const cy = ledger.cycles.find((c) => c.cycleKey === btn.dataset.cycleKey);
    if (!cy) return;
    const ics = generateDueICS({
      title: `Pay ${card.nickname}`,
      dueDateISO: cy.dueDateISO,
      amount: cy.balance,
      description: `${card.bank} (${normalizeOwner(card.owner)}) - Bill ${formatMonthLabel(cy.cycleKey)}: ${formatINR(cy.balance)}`
    });
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    downloadBlob(blob, `${card.nickname.toLowerCase().replace(/\s+/g, '-')}-due-${cy.dueDateISO}.ics`);
    showToast('Calendar reminder (.ics) downloaded');
  }
});

// ---------- App Init ----------

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  document.getElementById('pin-keypad').addEventListener('click', (e) => {
    const keyBtn = e.target.closest('[data-key]');
    if (keyBtn) handlePinKey(keyBtn.dataset.key);
  });

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });

  document.getElementById('btn-lock-now').addEventListener('click', () => {
    state.pin.unlocked = false;
    showPinScreen('unlock');
  });

  document.getElementById('btn-banner-backup').addEventListener('click', () => switchTab('settings'));
  document.getElementById('btn-banner-later').addEventListener('click', async () => {
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    await setMeta('backupSnoozeUntil', Date.now() + sevenDaysMs);
    document.getElementById('backup-banner').classList.add('hidden');
  });

  // Auto-lock if app is hidden for > 2 minutes
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      state.pin.hiddenAt = Date.now();
    } else if (state.pin.unlocked && state.pin.hiddenAt && Date.now() - state.pin.hiddenAt > 120000) {
      state.pin.unlocked = false;
      showPinScreen('unlock');
    }
  });

  const data = await loadAllData();
  state.cards = data.cards;
  state.purchases = data.purchases;
  state.payments = data.payments;
  state.statements = data.statements;

  const storedPin = await getMeta('appPin', null);
  state.pin.storedPin = storedPin;
  showPinScreen(storedPin ? 'unlock' : 'setup-1');
}

init();
