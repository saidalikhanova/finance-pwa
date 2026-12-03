import { getDb, getAll, getOne, put, remove } from '../db.js';
import { toEurCents } from '../money.js';
import { normalizeItems, itemsTotal, categoryAmountsEur } from '../items.js';

/**
 * @typedef {import('../money.js').Currency} Currency
 * @typedef {'expense' | 'income'} OperationType
 */

/**
 * @typedef {Object} Operation
 * @property {string} id
 * @property {OperationType} type
 * @property {string} date — ГГГГ-ММ-ДД
 * @property {Currency} currency
 * @property {number} amount — в минимальных единицах исходной валюты
 * @property {number | null} rate — тенге за евро × RATE_SCALE; null — курс не определён
 * @property {'nbk' | 'manual' | null} rateSource
 * @property {number | null} amountEur — в центах; null, пока курс не определён
 * @property {string} categoryId
 * @property {string} comment
 * @property {import('../items.js').Item[]} items — позиции покупки; при наличии сумма операции равна их сумме
 * @property {string} store — магазин (необязательно)
 * @property {string | null} photoId — фото чека
 * @property {string} [source] — источник оплаты (наличные, карта); пусто — не указан
 * @property {string | null} [debtId] — возврат долга (раздел «Мои долги»)
 * @property {string | null} [recurringId] — платёж по расписанию (например, оплата кредита)
 * @property {string | null} [scheduledDate] — дата платежа по графику (дата операции — фактическая)
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/** @type {Record<OperationType, string>} */
export const TYPE_LABEL = { expense: 'Расход', income: 'Доход' };

/** Сегодняшняя дата в формате ГГГГ-ММ-ДД по местному времени. */
export function todayISO() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/**
 * Проверяет поля и вычисляет сумму в евро.
 * @param {Partial<Operation>} input
 * @returns {Omit<Operation, 'id' | 'createdAt' | 'updatedAt'>}
 */
export function normalizeOperation(input) {
  if (input.type !== 'expense' && input.type !== 'income') throw new Error('Не указан тип операции');
  if (input.currency !== 'EUR' && input.currency !== 'KZT') throw new Error('Не указана валюта');
  const items = normalizeItems(input.items ?? []);
  // Покупка с позициями: сумма операции — сумма позиций, категория — категория первой позиции.
  const amount = items.length ? itemsTotal(items) : /** @type {number} */ (input.amount);
  const categoryId = items.length ? items[0].categoryId : input.categoryId;
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Сумма должна быть больше нуля');
  }
  if (!input.date || !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new Error('Не указана дата');
  if (!categoryId) throw new Error('Не выбрана категория');

  const rate = input.currency === 'EUR' ? null : (input.rate ?? null);
  const rateSource = input.currency === 'EUR' ? null : rate ? (input.rateSource ?? 'manual') : null;

  return {
    type: input.type,
    date: input.date,
    currency: input.currency,
    amount,
    rate,
    rateSource,
    amountEur: toEurCents(amount, input.currency, rate),
    categoryId,
    comment: (input.comment ?? '').trim(),
    items,
    store: (input.store ?? '').trim(),
    photoId: input.photoId ?? null,
    source: (input.source ?? '').trim(),
    debtId: input.debtId ?? null,
    recurringId: input.recurringId ?? null,
    scheduledDate: input.scheduledDate ?? null,
  };
}

/**
 * @param {Partial<Operation>} input
 * @param {IDBDatabase} [db]
 * @returns {Promise<Operation>}
 */
export async function createOperation(input, db) {
  const d = db ?? (await getDb());
  const now = new Date().toISOString();
  /** @type {Operation} */
  const op = { id: crypto.randomUUID(), ...normalizeOperation(input), createdAt: now, updatedAt: now };
  await put(d, 'operations', op);
  return op;
}

/**
 * @param {string} id
 * @param {Partial<Operation>} input
 * @param {IDBDatabase} [db]
 * @returns {Promise<Operation>}
 */
export async function updateOperation(id, input, db) {
  const d = db ?? (await getDb());
  const existing = await getOperation(id, d);
  if (!existing) throw new Error('Операция не найдена');
  /** @type {Operation} */
  const op = {
    ...existing,
    ...normalizeOperation({ ...existing, ...input }),
    updatedAt: new Date().toISOString(),
  };
  await put(d, 'operations', op);
  return op;
}

/**
 * @param {string} id
 * @param {IDBDatabase} [db]
 */
export async function deleteOperation(id, db) {
  const d = db ?? (await getDb());
  await removeAndReopen(id, d);
  await reassignAdvance(d);
}

/**
 * Если платёж месяца ждёт отметки, а оплата, сделанная в этом же месяце, засчитана
 * за более поздний срок (платёж записали дважды и удалили первую запись), —
 * переносит оплату на свободный срок, а поздний снова ждёт отметки.
 * @param {IDBDatabase} [db]
 * @returns {Promise<number>} сколько перенесено
 */
export async function reassignAdvance(db) {
  const d = db ?? (await getDb());
  /** @type {import('./planned.js').PlannedPayment[]} */
  const open = (await getAll(d, 'planned')).filter((p) => p.recurringId && !p.done).sort((a, b) => (a.date < b.date ? -1 : 1));
  let moved = 0;
  for (const p of open) {
    /** @type {Operation[]} */
    const ops = await getAll(d, 'operations');
    const op = ops
      .filter((o) => o.recurringId === p.recurringId && o.scheduledDate && o.scheduledDate > p.date && o.date.slice(0, 7) === p.date.slice(0, 7))
      .sort((a, b) => (/** @type {string} */ (a.scheduledDate) < /** @type {string} */ (b.scheduledDate) ? -1 : 1))[0];
    if (!op) continue;
    const later = /** @type {string} */ (op.scheduledDate);
    const now = new Date().toISOString();
    const empty = { done: false, operationId: null, receivedDate: null, receivedAmount: null };
    /** @type {import('./planned.js').PlannedPayment[]} */
    const linked = (await getAll(d, 'planned')).filter((x) => x.operationId === op.id);
    if (linked.length) {
      for (const x of linked) await put(d, 'planned', { ...x, ...empty, updatedAt: now });
    } else {
      await put(d, 'planned', { ...p, ...empty, id: `${p.recurringId}:${later}`, date: later, movedFrom: null, createdAt: now, updatedAt: now });
    }
    await put(d, 'planned', { ...p, done: true, operationId: op.id, receivedDate: op.date, receivedAmount: op.amount, updatedAt: now });
    await put(d, 'operations', { ...op, scheduledDate: p.date, updatedAt: now });
    moved++;
  }
  return moved;
}

/** @param {string} id @param {IDBDatabase} d */
async function removeAndReopen(id, d) {
  const op = await getOne(d, 'operations', id);
  await remove(d, 'operations', id);
  // Если операция была отметкой «Получила» / «Оплатила» — платёж снова ждёт отметки
  /** @type {import('./planned.js').PlannedPayment[]} */
  const planned = await getAll(d, 'planned');
  const linked = planned.filter((p) => p.operationId === id);
  for (const p of linked) {
    await put(d, 'planned', { ...p, done: false, operationId: null, receivedDate: null, receivedAmount: null, updatedAt: new Date().toISOString() });
  }
  // Оплата заранее по графику: платёж уже засчитан в графике, поэтому возвращаем его отдельной записью
  if (linked.length || !op?.recurringId || !op.scheduledDate) return;
  const s = await getOne(d, 'recurring', op.recurringId);
  if (!s?.confirm) return;
  const now = new Date().toISOString();
  await put(d, 'planned', {
    id: `${s.id}:${op.scheduledDate}`,
    name: s.name,
    type: s.type,
    amount: s.amount,
    currency: s.currency,
    categoryId: s.categoryId,
    date: op.scheduledDate,
    dateKind: 'day',
    movedFrom: null,
    recurringId: s.id,
    done: false,
    operationId: null,
    receivedDate: null,
    receivedAmount: null,
    createdAt: now,
  });
}

/**
 * @param {string} id
 * @param {IDBDatabase} [db]
 * @returns {Promise<Operation | undefined>}
 */
export async function getOperation(id, db) {
  const d = db ?? (await getDb());
  return getOne(d, 'operations', id);
}

/**
 * @typedef {Object} OperationFilter
 * @property {string} [from] — ГГГГ-ММ-ДД включительно
 * @property {string} [to] — ГГГГ-ММ-ДД включительно
 * @property {OperationType} [type]
 * @property {string} [categoryId]
 * @property {string[]} [categoryIds] — любая из категорий (категория и её статьи)
 */

/**
 * Операции по фильтру, новые сверху.
 * @param {OperationFilter} [filter]
 * @param {IDBDatabase} [db]
 * @returns {Promise<Operation[]>}
 */
export async function listOperations(filter = {}, db) {
  const d = db ?? (await getDb());
  let query;
  if (filter.from && filter.to) query = IDBKeyRange.bound(filter.from, filter.to);
  else if (filter.from) query = IDBKeyRange.lowerBound(filter.from);
  else if (filter.to) query = IDBKeyRange.upperBound(filter.to);

  /** @type {Operation[]} */
  let rows = await getAll(d, 'operations', { index: 'date', query });
  if (filter.type) rows = rows.filter((o) => o.type === filter.type);
  if (filter.categoryId) rows = rows.filter((o) => o.categoryId === filter.categoryId);
  // Категория вместе со статьями (и покупки, где есть позиции этих категорий)
  if (filter.categoryIds) {
    const set = new Set(filter.categoryIds);
    rows = rows.filter((o) => set.has(o.categoryId) || o.items?.some((it) => set.has(it.categoryId)));
  }
  return rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.createdAt.localeCompare(a.createdAt)));
}

/**
 * Факт по категориям за месяц в центах евро: { categoryId → сумма }.
 * Операции без курса не учитываются.
 * @param {string} month — ГГГГ-ММ
 * @param {IDBDatabase} [db]
 * @returns {Promise<Map<string, number>>}
 */
export async function sumByCategory(month, db) {
  const ops = await listOperations(monthRange(month), db);
  /** @type {Map<string, number>} */
  const totals = new Map();
  for (const o of ops) {
    for (const [categoryId, eur] of categoryAmountsEur(o)) {
      totals.set(categoryId, (totals.get(categoryId) ?? 0) + eur);
    }
  }
  return totals;
}

/**
 * Границы месяца: «2026-10» → { from: '2026-10-01', to: '2026-10-31' }.
 * @param {string} month — ГГГГ-ММ
 */
export function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}
