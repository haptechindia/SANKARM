import {
  clampDayToMonth,
  diffDaysISO,
  parseISODate,
  todayISO
} from './format.js';

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function normalizeOwner(owner) {
  const trimmed = String(owner || '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'me') return 'Me';
  return trimmed;
}

export function isMe(owner) {
  return normalizeOwner(owner) === 'Me';
}

function nextYearMonth(year, month) {
  return month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
}

export function toMonthKey(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

/**
 * Determine which billing cycle (YYYY-MM) a date belongs to for a credit card
 * with the given statementDay (1..31).
 */
export function getCycleKeyForDate(isoDate, statementDay) {
  const parts = parseISODate(isoDate);
  if (!parts) return null;
  const sDay = Math.max(1, Math.min(31, Number(statementDay) || 1));
  const stmtThisMonth = clampDayToMonth(parts.year, parts.month, sDay);
  if (isoDate <= stmtThisMonth) {
    return toMonthKey(parts.year, parts.month);
  }
  const next = nextYearMonth(parts.year, parts.month);
  return toMonthKey(next.year, next.month);
}

/**
 * Given a cycleKey (YYYY-MM), statementDay, and dueDay, compute the exact
 * statementDateISO and dueDateISO.
 */
export function getCycleDates(cycleKey, statementDay, dueDay) {
  const [yStr, mStr] = String(cycleKey).split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const sDay = Math.max(1, Math.min(31, Number(statementDay) || 1));
  const dDay = Math.max(1, Math.min(31, Number(dueDay) || 1));

  const statementDateISO = clampDayToMonth(year, month, sDay);
  const sameMonthDue = clampDayToMonth(year, month, dDay);

  let dueDateISO;
  if (dDay > sDay && sameMonthDue > statementDateISO) {
    dueDateISO = sameMonthDue;
  } else {
    const next = nextYearMonth(year, month);
    dueDateISO = clampDayToMonth(next.year, next.month, dDay);
  }

  return { statementDateISO, dueDateISO };
}

/**
 * Compute all billing cycles, balances, carry-forwards, and active dues for a single card.
 */
export function computeCardLedger(card, purchases = [], payments = [], statements = [], referenceDate = todayISO()) {
  const cardPurchases = purchases.filter((p) => p.cardId === card.id);
  const cardPayments = payments.filter((p) => p.cardId === card.id);
  const cardStatements = statements.filter((s) => s.cardId === card.id);

  if (card.type === 'debit') {
    const totalSpent = round2(cardPurchases.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));
    const totalPaid = round2(cardPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));
    const netBalance = round2(totalSpent - totalPaid);
    const owedToFriend = !isMe(card.owner) ? Math.max(0, netBalance) : 0;

    return {
      card,
      type: 'debit',
      cycles: [],
      activeDueCycle: null,
      totalSpent,
      totalPaid,
      currentBalance: owedToFriend,
      owedToFriend
    };
  }

  // Credit card
  const statementDay = Number(card.statementDay) || 15;
  const dueDay = Number(card.dueDay) || 5;

  const purchasesByCycle = new Map();
  for (const p of cardPurchases) {
    const cycleKey = getCycleKeyForDate(p.date, statementDay);
    if (!cycleKey) continue;
    if (!purchasesByCycle.has(cycleKey)) purchasesByCycle.set(cycleKey, []);
    purchasesByCycle.get(cycleKey).push(p);
  }

  const statementsByCycle = new Map();
  for (const s of cardStatements) {
    if (s.cycleKey) statementsByCycle.set(s.cycleKey, s);
  }

  const paymentsByCycle = new Map();
  for (const pay of cardPayments) {
    const cycleKey = pay.cycleKey || getCycleKeyForDate(pay.date, statementDay);
    if (!cycleKey) continue;
    if (!paymentsByCycle.has(cycleKey)) paymentsByCycle.set(cycleKey, []);
    paymentsByCycle.get(cycleKey).push(pay);
  }

  const currentCycleKey = getCycleKeyForDate(referenceDate, statementDay);
  const cycleKeySet = new Set([
    ...purchasesByCycle.keys(),
    ...paymentsByCycle.keys(),
    ...statementsByCycle.keys()
  ]);
  if (currentCycleKey && cycleKeySet.size > 0) {
    cycleKeySet.add(currentCycleKey);
  }

  const sortedKeys = Array.from(cycleKeySet).sort();
  const cycles = [];
  let runningCarryForward = 0;

  for (const cycleKey of sortedKeys) {
    const { statementDateISO, dueDateISO } = getCycleDates(cycleKey, statementDay, dueDay);
    const cyclePurchases = purchasesByCycle.get(cycleKey) || [];
    const cyclePayments = paymentsByCycle.get(cycleKey) || [];
    const stmt = statementsByCycle.get(cycleKey) || null;

    const purchasesTotal = round2(cyclePurchases.reduce((s, p) => s + (Number(p.amount) || 0), 0));
    const carryForwardIn = round2(runningCarryForward);
    const calculatedBilled = round2(carryForwardIn + purchasesTotal);

    const hasActualStatement =
      stmt !== null &&
      stmt.actualAmount !== undefined &&
      stmt.actualAmount !== null &&
      stmt.actualAmount !== '';

    const billedAmount = hasActualStatement ? round2(Number(stmt.actualAmount)) : calculatedBilled;
    const minimumDue = stmt && stmt.minimumDue !== undefined && stmt.minimumDue !== '' ? round2(Number(stmt.minimumDue)) : 0;
    const interestAndCharges =
      stmt && stmt.interestAndCharges !== undefined && stmt.interestAndCharges !== ''
        ? round2(Number(stmt.interestAndCharges))
        : 0;

    const paidAmount = round2(cyclePayments.reduce((s, p) => s + (Number(p.amount) || 0), 0));
    const balance = round2(billedAmount - paidAmount);
    runningCarryForward = balance;

    const isStatementGenerated = referenceDate >= statementDateISO;
    const daysUntilDue = diffDaysISO(dueDateISO, referenceDate);

    let status = 'empty';
    if (billedAmount <= 0 && paidAmount <= 0 && purchasesTotal <= 0) {
      status = 'empty';
    } else if (balance <= 0) {
      status = 'paid';
    } else if (!isStatementGenerated && !hasActualStatement) {
      status = 'unbilled';
    } else if (daysUntilDue < 0) {
      status = 'overdue';
    } else if (daysUntilDue <= 5) {
      status = 'due-soon';
    } else {
      status = 'upcoming';
    }

    cycles.push({
      cardId: card.id,
      cycleKey,
      statementDateISO,
      dueDateISO,
      daysUntilDue,
      carryForwardIn,
      purchasesTotal,
      calculatedBilled,
      billedAmount,
      hasActualStatement,
      minimumDue,
      interestAndCharges,
      statementNotes: stmt?.notes || '',
      paidAmount,
      balance,
      isStatementGenerated,
      status,
      purchases: cyclePurchases,
      payments: cyclePayments
    });
  }

  // Mark any older unpaid cycle as 'rolled-over' if a newer cycle is already generated/billed
  let latestGeneratedIdx = -1;
  for (let i = 0; i < cycles.length; i++) {
    if (cycles[i].isStatementGenerated || cycles[i].hasActualStatement) {
      latestGeneratedIdx = i;
    }
  }
  for (let i = 0; i < latestGeneratedIdx; i++) {
    if (cycles[i].balance > 0) {
      cycles[i].status = 'rolled-over';
    }
  }

  const activeDueCycle =
    latestGeneratedIdx >= 0 && cycles[latestGeneratedIdx].balance > 0
      ? cycles[latestGeneratedIdx]
      : null;

  const latestCycle = cycles.length > 0 ? cycles[cycles.length - 1] : null;
  const currentBalance = latestCycle ? Math.max(0, latestCycle.balance) : 0;

  return {
    card,
    type: 'credit',
    cycles,
    activeDueCycle,
    latestCycle,
    currentBalance,
    owedToFriend: !isMe(card.owner) ? currentBalance : 0
  };
}

/**
 * Compute full dashboard summary across all cards, purchases, payments, and statements.
 */
export function computeDashboardSummary(
  { cards = [], purchases = [], payments = [], statements = [] },
  referenceDate = todayISO()
) {
  const currentMonthKey = referenceDate.slice(0, 7);

  const cardLedgers = cards.map((card) =>
    computeCardLedger(card, purchases, payments, statements, referenceDate)
  );

  // Total spent this calendar month (all purchases dated in currentMonthKey)
  const spentThisMonth = round2(
    purchases
      .filter((p) => String(p.date || '').startsWith(currentMonthKey))
      .reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
  );

  // Total balance to pay (credit card unpaid balances + friend debit card owed balances)
  const totalBalanceToPay = round2(
    cardLedgers.reduce((sum, l) => sum + l.currentBalance, 0)
  );

  // Upcoming & overdue dues sorted by dueDateISO ascending
  const dues = cardLedgers
    .filter((l) => l.type === 'credit' && l.activeDueCycle && l.activeDueCycle.balance > 0)
    .map((l) => ({
      card: l.card,
      cycle: l.activeDueCycle
    }))
    .sort((a, b) => a.cycle.dueDateISO.localeCompare(b.cycle.dueDateISO));

  // Amount owed per friend (for cards owned by friends)
  const friendMap = new Map();
  for (const ledger of cardLedgers) {
    const owner = normalizeOwner(ledger.card.owner);
    if (owner === 'Me') continue;
    if (!friendMap.has(owner)) {
      friendMap.set(owner, { friendName: owner, amountOwed: 0, cards: [] });
    }
    const entry = friendMap.get(owner);
    entry.amountOwed = round2(entry.amountOwed + ledger.owedToFriend);
    entry.cards.push({
      card: ledger.card,
      owed: ledger.owedToFriend
    });
  }
  const owedPerFriend = Array.from(friendMap.values()).sort((a, b) => b.amountOwed - a.amountOwed);

  return {
    referenceDate,
    currentMonthKey,
    spentThisMonth,
    totalBalanceToPay,
    dues,
    owedPerFriend,
    cardLedgers
  };
}

/**
 * Filter purchases and payments by month, cardId, and card owner for Monthly History.
 */
export function computeMonthlyHistory(
  { cards = [], purchases = [], payments = [] },
  { monthKey = '', cardId = 'all', owner = 'all' } = {}
) {
  const cardById = new Map(cards.map((c) => [c.id, c]));

  const matchesFilter = (item) => {
    const card = cardById.get(item.cardId);
    if (monthKey && !String(item.date || '').startsWith(monthKey)) return false;
    if (cardId !== 'all' && item.cardId !== cardId) return false;
    if (owner !== 'all') {
      const cardOwner = card ? normalizeOwner(card.owner) : '';
      if (cardOwner !== owner) return false;
    }
    return true;
  };

  const filteredPurchases = purchases
    .filter(matchesFilter)
    .sort((a, b) => b.date.localeCompare(a.date));

  const filteredPayments = payments
    .filter(matchesFilter)
    .sort((a, b) => b.date.localeCompare(a.date));

  const totalSpent = round2(filteredPurchases.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const totalPaid = round2(filteredPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0));

  return {
    purchases: filteredPurchases,
    payments: filteredPayments,
    totalSpent,
    totalPaid
  };
}
