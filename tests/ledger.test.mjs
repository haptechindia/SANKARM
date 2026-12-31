import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatCardDigits,
  formatDateDDMMYYYY,
  formatINR,
  generateDueICS
} from '../js/format.js';
import {
  computeCardLedger,
  computeDashboardSummary,
  computeMonthlyHistory,
  getCycleDates,
  getCycleKeyForDate
} from '../js/ledger.js';

test('Indian number format and dd-mm-yyyy date format', () => {
  assert.equal(formatINR(100000), '₹1,00,000');
  assert.equal(formatINR(1250.5), '₹1,250.50');
  assert.equal(formatDateDDMMYYYY('2026-12-31'), '31-12-2026');
  assert.equal(formatCardDigits('4532111122229876', true), '•••• •••• •••• 9876');
  assert.equal(formatCardDigits('4532111122229876', false), '4532 1111 2222 9876');
});

test('Billing cycle assignment and due dates handle statement boundaries and Feb', () => {
  // Statement on 15th, due on 5th of next month
  assert.equal(getCycleKeyForDate('2026-12-10', 15), '2026-12');
  assert.equal(getCycleKeyForDate('2026-12-15', 15), '2026-12');
  assert.equal(getCycleKeyForDate('2026-12-16', 15), '2027-01');

  const decDates = getCycleDates('2026-12', 15, 5);
  assert.equal(decDates.statementDateISO, '2026-12-15');
  assert.equal(decDates.dueDateISO, '2027-01-05');

  // Statement on 5th, due on 25th of same month
  const sameMonthDates = getCycleDates('2026-12', 5, 25);
  assert.equal(sameMonthDates.statementDateISO, '2026-12-05');
  assert.equal(sameMonthDates.dueDateISO, '2026-12-25');

  // Statement on 31st in Feb 2026 (non-leap year)
  assert.equal(getCycleKeyForDate('2026-02-28', 31), '2026-02');
  const febDates = getCycleDates('2026-02', 31, 10);
  assert.equal(febDates.statementDateISO, '2026-02-28');
  assert.equal(febDates.dueDateISO, '2026-03-10');
});

test('Partial payments, actual statement with interest/charges, and carry-forward', () => {
  const card = {
    id: 'c1',
    nickname: 'HDFC Millennia',
    bank: 'HDFC',
    type: 'credit',
    owner: 'Me',
    digits: '4532111122229876',
    creditLimit: 200000,
    statementDay: 15,
    dueDay: 5
  };

  const purchases = [
    { id: 'p1', cardId: 'c1', date: '2026-12-10', amount: 12000, whatFor: 'Flight', whoFor: 'Me' },
    { id: 'p2', cardId: 'c1', date: '2026-12-22', amount: 3500, whatFor: 'Groceries', whoFor: 'Me' }
  ];

  // Two partial payments against 2026-12 bill
  const payments = [
    { id: 'pay1', cardId: 'c1', date: '2026-12-20', amount: 5000, method: 'UPI', cycleKey: '2026-12' },
    { id: 'pay2', cardId: 'c1', date: '2026-12-28', amount: 2000, method: 'NEFT', cycleKey: '2026-12' }
  ];

  // Actual statement includes ₹250 interest/charges -> 12,250 instead of 12,000
  const statements = [
    { id: 'c1__2026-12', cardId: 'c1', cycleKey: '2026-12', actualAmount: 12250, minimumDue: 1200, interestAndCharges: 250 }
  ];

  // Reference date: 2026-12-31 (5 days before 2027-01-05 due date)
  const ledgerDec = computeCardLedger(card, purchases, payments, statements, '2026-12-31');
  assert.equal(ledgerDec.cycles.length, 2);

  const decCycle = ledgerDec.cycles[0];
  assert.equal(decCycle.cycleKey, '2026-12');
  assert.equal(decCycle.purchasesTotal, 12000);
  assert.equal(decCycle.calculatedBilled, 12000);
  assert.equal(decCycle.billedAmount, 12250);
  assert.equal(decCycle.paidAmount, 7000);
  assert.equal(decCycle.balance, 5250);
  assert.equal(decCycle.daysUntilDue, 5);
  assert.equal(decCycle.status, 'due-soon');

  const janCycle = ledgerDec.cycles[1];
  assert.equal(janCycle.cycleKey, '2027-01');
  assert.equal(janCycle.carryForwardIn, 5250);
  assert.equal(janCycle.purchasesTotal, 3500);
  assert.equal(janCycle.billedAmount, 8750);
  assert.equal(janCycle.balance, 8750);
  assert.equal(janCycle.status, 'unbilled');

  // Active due is Dec cycle (5250 due on 2027-01-05), while total card balance is 8750
  assert.equal(ledgerDec.activeDueCycle.cycleKey, '2026-12');
  assert.equal(ledgerDec.currentBalance, 8750);

  // Move to 2027-01-20 (after Jan 15 statement): Dec unpaid balance rolled into Jan bill
  const ledgerJan = computeCardLedger(card, purchases, payments, statements, '2027-01-20');
  assert.equal(ledgerJan.cycles[0].status, 'rolled-over');
  assert.equal(ledgerJan.activeDueCycle.cycleKey, '2027-01');
  assert.equal(ledgerJan.activeDueCycle.billedAmount, 8750);
  assert.equal(ledgerJan.currentBalance, 8750);
});

test('Debit cards have no due date and friend debit card tracks owed amount', () => {
  const friendDebit = {
    id: 'd1',
    nickname: 'SBI Debit (Priya)',
    bank: 'SBI',
    type: 'debit',
    owner: 'Priya',
    digits: '6521555566667788'
  };

  const purchases = [
    { id: 'p1', cardId: 'd1', date: '2026-12-20', amount: 2500, whatFor: 'Dinner', whoFor: 'Me' }
  ];
  const payments = [
    { id: 'pay1', cardId: 'd1', date: '2026-12-25', amount: 1000, method: 'UPI' }
  ];

  const ledger = computeCardLedger(friendDebit, purchases, payments, [], '2026-12-31');
  assert.equal(ledger.activeDueCycle, null);
  assert.equal(ledger.owedToFriend, 1500);
  assert.equal(ledger.currentBalance, 1500);
});

test('Dashboard summary, sorting dues, owed per friend, monthly history, and .ics generation', () => {
  const data = {
    cards: [
      { id: 'c1', nickname: 'HDFC', bank: 'HDFC', type: 'credit', owner: 'Me', statementDay: 15, dueDay: 5 },
      { id: 'c2', nickname: 'ICICI', bank: 'ICICI', type: 'credit', owner: 'Rahul', statementDay: 18, dueDay: 4 },
      { id: 'd1', nickname: 'SBI Debit', bank: 'SBI', type: 'debit', owner: 'Priya' }
    ],
    purchases: [
      { id: 'p1', cardId: 'c1', date: '2026-12-10', amount: 12000, whatFor: 'Flight', whoFor: 'Me' },
      { id: 'p2', cardId: 'c2', date: '2026-12-12', amount: 8400, whatFor: 'Monitor', whoFor: 'Me' },
      { id: 'p3', cardId: 'd1', date: '2026-12-20', amount: 2500, whatFor: 'Dinner', whoFor: 'Me' }
    ],
    payments: [
      { id: 'pay1', cardId: 'c1', date: '2026-12-20', amount: 5000, method: 'UPI', cycleKey: '2026-12' },
      { id: 'pay2', cardId: 'd1', date: '2026-12-25', amount: 1000, method: 'UPI' }
    ],
    statements: []
  };

  const summary = computeDashboardSummary(data, '2026-12-31');
  assert.equal(summary.spentThisMonth, 22900);
  // 7000 (HDFC) + 8400 (ICICI) + 1500 (Priya debit) = 16900
  assert.equal(summary.totalBalanceToPay, 16900);

  // Dues sorted by dueDateISO: ICICI due 2027-01-04 before HDFC due 2027-01-05
  assert.equal(summary.dues.length, 2);
  assert.equal(summary.dues[0].card.id, 'c2');
  assert.equal(summary.dues[1].card.id, 'c1');

  // Owed per friend
  assert.equal(summary.owedPerFriend.length, 2);
  assert.equal(summary.owedPerFriend[0].friendName, 'Rahul');
  assert.equal(summary.owedPerFriend[0].amountOwed, 8400);
  assert.equal(summary.owedPerFriend[1].friendName, 'Priya');
  assert.equal(summary.owedPerFriend[1].amountOwed, 1500);

  // Monthly history filter by owner
  const rahulHistory = computeMonthlyHistory(data, { monthKey: '2026-12', owner: 'Rahul' });
  assert.equal(rahulHistory.totalSpent, 8400);
  assert.equal(rahulHistory.purchases.length, 1);

  // .ics file output
  const ics = generateDueICS({
    title: 'Pay ICICI',
    dueDateISO: '2027-01-04',
    amount: 8400,
    description: 'ICICI Bill'
  });
  assert.ok(ics.includes('BEGIN:VCALENDAR'));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20270104'));
  assert.ok(ics.includes('SUMMARY:Pay ICICI'));
});
