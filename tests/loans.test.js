import { test, assert } from './runner.js';
import { openDatabase, deleteDatabase, MIGRATIONS, put, getAll } from '../src/db.js';
import { listBanks, addBank, renameBank, removeBank } from '../src/repo/banks.js';
import { createSchedule, getSchedule, generateDue } from '../src/repo/recurring.js';
import { listPlanned } from '../src/repo/planned.js';
import { listOperations } from '../src/repo/operations.js';
import { ensureLoanCategory, loanDue, loanLeft, settleLoanPayment, loanPayments } from '../src/repo/loans.js';
import { createOperation, deleteOperation } from '../src/repo/operations.js';
import { listUpcoming } from '../src/repo/upcoming.js';
import { loanName, loanPurpose, scheduledInMonth, isLoanCategory } from '../src/loans.js';
import { monthEvents } from '../src/calendar-events.js';

const DB = 'finance-test-loans';
const T = 100;

async function fresh() {
  await deleteDatabase(DB);
  return openDatabase(DB);
}

test('банки: справочник — добавить, без дублей, переименовать вместе с кредитами, убрать', async () => {
  const db = await fresh();
  await addBank(' Kaspi ', db);
  await addBank('Halyk', db);
  await assert.rejects(() => addBank('kaspi', db), 'дубль без учёта регистра');
  await assert.rejects(() => addBank('  ', db), 'пустое название');
  assert.deepEqual(await listBanks(db), ['Halyk', 'Kaspi']);
  const s = await createSchedule({ name: loanName('Kaspi', 'авто'), bank: 'Kaspi', type: 'expense', amount: 45000 * T, currency: 'KZT', categoryId: 'loans', period: 'monthly', startDate: '2026-11-15', endType: 'count', count: 10, confirm: true }, db);
  await renameBank('Kaspi', 'Kaspi Bank', db);
  const r = await getSchedule(s.id, db);
  assert.equal(r?.bank, 'Kaspi Bank', 'у кредита банк переименован');
  assert.equal(r?.name, 'Kaspi Bank · авто');
  await removeBank('Halyk', db);
  assert.deepEqual(await listBanks(db), ['Kaspi Bank']);
  db.close();
});

test('с подтверждением (кредит, страховка) — ждут «Отметить оплату»; без него — записываются сами', async () => {
  const db = await fresh();
  const loan = await createSchedule({ name: 'Кредит Kaspi', bank: 'Kaspi', type: 'expense', amount: 45000 * T, currency: 'KZT', categoryId: 'loans', period: 'monthly', startDate: '2026-10-15', endType: 'count', count: 3, confirm: true }, db);
  const rent = await createSchedule({ name: 'Аренда', type: 'expense', amount: 900_00, currency: 'EUR', categoryId: 'rent', period: 'monthly', startDate: '2026-10-01', confirm: true }, db);
  const auto = await createSchedule({ name: 'Интернет', type: 'expense', amount: 10_00, currency: 'EUR', categoryId: 'net', period: 'monthly', startDate: '2026-10-01' }, db);
  assert.equal(auto.confirm, false);
  assert.equal(loan.confirm, true);
  assert.equal(loan.bank, 'Kaspi');
  assert.equal(rent.confirm, true, 'подтверждение — и у обычного расхода, если его попросили (страховка и т. п.)');
  assert.equal(rent.bank, null);
  await generateDue('2026-11-20', db);
  const ops = await listOperations({}, db);
  assert.deepEqual(ops.map((o) => o.comment), ['Интернет', 'Интернет'], 'с подтверждением (кредит, аренда) сами в расходы не попадают');
  const toPay = await listPlanned({ type: 'expense' }, db);
  assert.deepEqual(toPay.filter((p) => p.recurringId === loan.id).map((p) => p.date), ['2026-10-15', '2026-11-15'], 'платежи по кредиту ждут «Оплачено»');
  db.close();
});

test('кредит: название, план месяца по графику, окончание', () => {
  assert.equal(loanName('Kaspi'), 'Кредит Kaspi');
  assert.equal(loanName('Kaspi', ' ипотека '), 'Kaspi · ипотека');
  assert.equal(loanPurpose({ name: 'Kaspi · ипотека', bank: 'Kaspi' }), 'ипотека');
  assert.equal(loanPurpose({ name: 'Кредит Kaspi', bank: 'Kaspi' }), '');
  assert.ok(isLoanCategory({ name: 'Кредиты', kind: 'expense' }));
  const s = /** @type {any} */ ({ id: 'a', type: 'expense', categoryId: 'loans', status: 'active', period: 'monthly', startDate: '2026-10-15', endType: 'count', count: 2, intervalDays: 0, amount: 45000 * T, currency: 'KZT' });
  const paused = { ...s, id: 'b', status: 'paused' };
  assert.equal(scheduledInMonth([s, paused], 'loans', '2026-10').length, 1, 'приостановленный не входит');
  assert.equal(scheduledInMonth([s], 'loans', '2026-11')[0].date, '2026-11-15');
  assert.equal(scheduledInMonth([s], 'loans', '2026-12').length, 0, 'после последнего платежа — нет');
  assert.equal(scheduledInMonth([s], 'other', '2026-10').length, 0);
});

test('кредит в календаре — с подписью «кредит»', () => {
  const upcoming = /** @type {any[]} */ ([{ date: '2026-11-15', name: 'Кредит Kaspi', type: 'expense', amount: 45000 * T, currency: 'KZT', categoryId: 'loans', source: 'recurring', refId: 'a' }]);
  const r = monthEvents({ month: '2026-11', upcoming, planned: [], sources: [], debts: [], loanCategories: ['loans'] });
  assert.equal(r.dated[0].sub, 'кредит');
});

test('миграция 11: «Кредиты» у существующих категорий, банк у платежей', async () => {
  await deleteDatabase(DB);
  let db = await openDatabase(DB, MIGRATIONS.filter((m) => m.version <= 10));
  await put(db, 'categories', { id: 'food', name: 'Продукты', kind: 'expense', archived: false, order: 0, createdAt: '' });
  await put(db, 'recurring', { id: 'r', name: 'Интернет', type: 'expense', amount: 1, currency: 'EUR', categoryId: 'food', period: 'monthly', intervalDays: 0, startDate: '2026-10-01', endType: 'none', endDate: null, count: null, status: 'active', generatedCount: 0, lastGeneratedDate: null, createdAt: '', updatedAt: '' });
  db.close();
  db = await openDatabase(DB);
  const cats = /** @type {any[]} */ (await getAll(db, 'categories'));
  const loans = cats.find((c) => c.name === 'Кредиты');
  assert.ok(loans, 'категория добавлена');
  assert.equal(loans.order, 1, 'в конце списка');
  assert.equal(/** @type {any[]} */ (await getAll(db, 'recurring'))[0].bank, null);
  assert.equal(await ensureLoanCategory(db), loans.id, 'повторно не создаётся');
  db.close();

  await deleteDatabase(DB);
  db = await openDatabase(DB);
  assert.equal((await getAll(db, 'categories')).length, 0, 'новая база: категории придут из списка по умолчанию');
  db.close();
});

test('кредит: сумма кредита (основной долг) сохраняется; миграция 12', async () => {
  const db = await fresh();
  const base = { name: 'Кредит Kaspi', bank: 'Kaspi', type: /** @type {const} */ ('expense'), amount: 45000 * T, currency: /** @type {const} */ ('KZT'), categoryId: 'loans', period: /** @type {const} */ ('monthly'), startDate: '2026-11-15', confirm: true };
  const s = await createSchedule({ ...base, principal: 2_000_000 * T }, db);
  assert.equal(s.principal, 2_000_000 * T);
  assert.equal((await createSchedule({ ...base }, db)).principal, null, 'необязательно');
  await assert.rejects(() => createSchedule({ ...base, principal: -1 }, db), 'не меньше нуля');
  const plain = await createSchedule({ ...base, bank: null, principal: 5 }, db);
  assert.equal(plain.principal, null, 'только у кредитов');
  db.close();

  await deleteDatabase(DB);
  let old = await openDatabase(DB, MIGRATIONS.filter((m) => m.version <= 11));
  await put(old, 'recurring', { id: 'r', name: 'Кредит', bank: 'Kaspi', type: 'expense', amount: 1, currency: 'KZT', categoryId: 'x', period: 'monthly', intervalDays: 0, startDate: '2026-10-01', endType: 'none', endDate: null, count: null, status: 'active', generatedCount: 0, lastGeneratedDate: null, createdAt: '', updatedAt: '' });
  old.close();
  old = await openDatabase(DB);
  assert.equal(/** @type {any[]} */ (await getAll(old, 'recurring'))[0].principal, null);
  old.close();
});

test('кредит: «Оплачено» — заранее, в срок и просроченный; оплата привязана к кредиту', async () => {
  const db = await fresh();
  const loan = await createSchedule({ name: 'Кредит Kaspi', bank: 'Kaspi', type: 'expense', amount: 45000 * T, currency: 'KZT', categoryId: 'loans', period: 'monthly', startDate: '2026-11-15', endType: 'count', count: 2, confirm: true }, db);
  const other = await createSchedule({ name: 'Кредит Halyk', bank: 'Halyk', type: 'expense', amount: 30000 * T, currency: 'KZT', categoryId: 'loans', period: 'monthly', startDate: '2026-11-05', confirm: true }, db);
  const pay = async (/** @type {any} */ s, /** @type {string} */ date) => {
    const due = await loanDue(s, db);
    const op = await createOperation({ type: 'expense', amount: s.amount, currency: 'KZT', date, categoryId: 'loans', comment: s.name, rate: 5000000, recurringId: s.id, scheduledDate: due?.date }, db);
    await settleLoanPayment(s, /** @type {any} */ (due), { operationId: op.id, date, amount: s.amount }, db);
    return due;
  };

  // Заранее: 12 ноября за платёж 15 ноября
  const d1 = await pay(loan, '2026-11-12');
  assert.equal(d1?.date, '2026-11-15');
  let s = await getSchedule(loan.id, db);
  assert.equal(s?.generatedCount, 1);
  assert.equal(await generateDue('2026-11-20', db) >= 0, true);
  assert.equal((await listPlanned({ type: 'expense' }, db)).filter((p) => p.recurringId === loan.id).length, 0, '15-го «к оплате» не появляется — уже оплачено');
  assert.equal((await loanDue(/** @type {any} */ (await getSchedule(loan.id, db)), db))?.date, '2026-12-15', 'следующий — декабрь');
  const up = await listUpcoming('2026-11-01', '2026-11-30', db);
  assert.ok(!up.some((u) => u.name === 'Кредит Kaspi'), 'в календаре ноябрьский платёж больше не висит');

  // Просроченный «к оплате» по другому кредиту закрывается оплатой
  const due2 = await loanDue(/** @type {any} */ (await getSchedule(other.id, db)), db);
  assert.equal(due2?.planned?.date, '2026-11-05', 'создан «к оплате» за 5 ноября');
  await pay(await getSchedule(other.id, db), '2026-11-20');
  assert.equal((await listPlanned({ type: 'expense' }, db)).filter((p) => p.recurringId === other.id).length, 0);

  // Последний платёж по Kaspi — кредит выплачен
  await pay(await getSchedule(loan.id, db), '2026-12-10');
  s = await getSchedule(loan.id, db);
  assert.equal(s?.status, 'finished');
  assert.equal(await loanDue(/** @type {any} */ (s), db), null);

  const history = await loanPayments(loan.id, db);
  assert.deepEqual(history.map((o) => o.date), ['2026-12-10', '2026-11-12'], 'история — только этого кредита, новые сверху');
  assert.deepEqual(history.map((o) => o.scheduledDate), ['2026-12-15', '2026-11-15'], 'видна и дата по графику, и фактическая');
  db.close();
});

test('кредит: удаление оплаты заранее возвращает платёж, он не теряется', async () => {
  const db = await fresh();
  const s = await createSchedule({ name: 'Кредит', bank: 'Kaspi', type: 'expense', amount: 2000, currency: 'EUR', categoryId: 'loans', period: 'monthly', startDate: '2999-01-11', endType: 'count', count: 3, confirm: true }, db);
  const due = await loanDue(s, db);
  assert.equal(due?.date, '2999-01-11');
  const op = await createOperation({ type: 'expense', amount: 2000, currency: 'EUR', categoryId: 'loans', date: '2026-11-01', recurringId: s.id, scheduledDate: due.date }, db);
  await settleLoanPayment(s, due, { operationId: op.id, date: op.date, amount: op.amount }, db);
  const paid = await getSchedule(s.id, db);
  assert.equal((await loanDue(paid, db))?.date, '2999-02-11', 'следующий платёж');
  await deleteOperation(op.id, db);
  const after = await getSchedule(s.id, db);
  assert.equal((await loanDue(after, db))?.date, '2999-01-11', 'платёж снова ждёт оплаты');
  assert.equal((await loanLeft(after, db))?.count, 3, 'платежей снова три');
  assert.equal((await listPlanned({}, db)).length, 1);
  db.close();
});

test('удаление обычной операции по расписанию не создаёт лишних платежей', async () => {
  const db = await fresh();
  const s = await createSchedule({ name: 'Подписка', type: 'expense', amount: 500, currency: 'EUR', categoryId: 'c', period: 'monthly', startDate: '2026-10-05' }, db);
  await generateDue('2026-10-20', db);
  const [op] = await listOperations({ type: 'expense' }, db);
  assert.equal(op.recurringId, s.id);
  await deleteOperation(op.id, db);
  assert.equal((await listPlanned({}, db)).length, 0);
  db.close();
});

test('ручная операция закрывает ожидающий платёж (аренда): разовый и по расписанию', async () => {
  const { autoLinkPayment, pendingFor, pickOne } = await import('../src/repo/pay-link.js');
  const { createPlanned, getPlanned } = await import('../src/repo/planned.js');
  const db = await fresh();
  const rent = await createSchedule({ name: 'Аренда', type: 'expense', amount: 900_00, currency: 'EUR', categoryId: 'rent', period: 'monthly', startDate: '2026-11-10', confirm: true }, db);
  // Расход записан вручную до срока: платёж по расписанию закрывается, в срок он не появится снова
  const op = await createOperation({ type: 'expense', amount: 900_00, currency: 'EUR', date: '2026-11-05', categoryId: 'rent' }, db);
  assert.equal(await autoLinkPayment(op, db), 'Аренда');
  const after = await getSchedule(rent.id, db);
  assert.equal(after?.generatedCount, 1, 'ноябрьский платёж засчитан');
  const saved = (await listOperations({}, db)).find((o) => o.id === op.id);
  assert.equal(saved?.recurringId, rent.id);
  assert.equal(saved?.scheduledDate, '2026-11-10');
  assert.equal((await pendingFor({ type: 'expense', categoryId: 'rent', date: '2026-11-20' }, db)).length, 0, 'в ноябре больше нечего оплачивать');

  // Разовый платёж: закрывается, удаление операции возвращает его
  const one = await createPlanned({ name: 'Страховка', type: 'expense', amount: 50_00, currency: 'EUR', categoryId: 'ins', date: '2026-11-12', dateKind: 'day' }, db);
  const op2 = await createOperation({ type: 'expense', amount: 48_00, currency: 'EUR', date: '2026-11-08', categoryId: 'ins' }, db);
  assert.equal(await autoLinkPayment(op2, db), 'Страховка');
  assert.equal((await getPlanned(one.id, db))?.done, true);
  await deleteOperation(op2.id, db);
  assert.equal((await getPlanned(one.id, db))?.done, false, 'без операции платёж снова ждёт отметки');

  // Два платежа в категории: связываем только по точной сумме, иначе не трогаем
  await createPlanned({ name: 'Свет', type: 'expense', amount: 30_00, currency: 'EUR', categoryId: 'home', date: '2026-11-15', dateKind: 'day' }, db);
  await createPlanned({ name: 'Вода', type: 'expense', amount: 20_00, currency: 'EUR', categoryId: 'home', date: '2026-11-16', dateKind: 'day' }, db);
  const odd = await createOperation({ type: 'expense', amount: 25_00, currency: 'EUR', date: '2026-11-10', categoryId: 'home' }, db);
  assert.equal(await autoLinkPayment(odd, db), null, 'неясно, какой из двух — не связываем');
  const exact = await createOperation({ type: 'expense', amount: 20_00, currency: 'EUR', date: '2026-11-10', categoryId: 'home' }, db);
  assert.equal(await autoLinkPayment(exact, db), 'Вода');
  assert.equal(pickOne({ amount: 1, currency: 'EUR' }, []), null);
  // Другая категория или другой месяц — не трогаем
  const other = await createOperation({ type: 'expense', amount: 900_00, currency: 'EUR', date: '2026-11-05', categoryId: 'food' }, db);
  assert.equal(await autoLinkPayment(other, db), null);
  db.close();
});

test('платёж записан дважды и удалён первый: оплата переходит на текущий месяц', async () => {
  const db = await fresh();
  const s = await createSchedule({ name: 'Claude', type: 'expense', amount: 24_00, currency: 'EUR', categoryId: 'subs', period: 'monthly', startDate: '2026-12-03', confirm: true }, db);
  await generateDue('2026-12-03', db);
  const pay = async () => {
    const cur = /** @type {any} */ (await getSchedule(s.id, db));
    const due = /** @type {any} */ (await loanDue(cur, db));
    const op = await createOperation({ type: 'expense', amount: 24_00, currency: 'EUR', date: '2026-12-03', categoryId: 'subs', recurringId: s.id, scheduledDate: due.date }, db);
    await settleLoanPayment(cur, due, { operationId: op.id, date: op.date, amount: op.amount }, db);
    return op;
  };
  const first = await pay();
  const second = await pay();
  assert.equal(second.scheduledDate, '2027-01-03', 'вторая запись ушла на январь');
  await deleteOperation(first.id, db);
  const planned = await listPlanned({ includeDone: true }, db);
  assert.equal(planned.find((p) => p.date === '2026-12-03')?.operationId, second.id, 'декабрь оплачен оставшейся записью');
  assert.equal(planned.find((p) => p.date === '2027-01-03')?.done, false, 'январь ждёт оплаты');
  const due = await loanDue(/** @type {any} */ (await getSchedule(s.id, db)), db);
  assert.equal(due?.date, '2027-01-03');
  assert.equal((await listUpcoming('2027-01-01', '2027-01-31', db)).length, 1, 'январь не задвоился');
  db.close();
});
