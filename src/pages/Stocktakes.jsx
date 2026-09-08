import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useI18n } from '../i18n/index.jsx';
import { useApi, useAction } from '../hooks/useApi.js';
import { api } from '../api/client.js';
import { useFilters } from '../components/FilterBar.jsx';
import { PageHeader } from '../components/Layout.jsx';
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  InlineError,
  Modal,
  SkeletonTable,
  useToast,
} from '../components/ui.jsx';

export default function Stocktakes() {
  const { t, money, date, num } = useI18n();
  const navigate = useNavigate();
  const { push } = useToast();
  const { get, setMany, query } = useFilters();
  const { run, busy, error: actionError, clearError } = useAction();

  const list = useApi(`/stocktakes${query ? `?${query}` : ''}`, [query]);
  const [newOpen, setNewOpen] = useState(false);
  const [deleteFor, setDeleteFor] = useState(null);

  return (
    <div className="space-y-4">
      <PageHeader title={t('stocktake.title')} subtitle={t('stocktake.formula')}>
        <button type="button" className="btn-primary btn-sm" onClick={() => setNewOpen(true)}>
          {t('stocktake.new')}
        </button>
      </PageHeader>

      <SearchBar get={get} setMany={setMany} />

      <InlineError error={actionError} />

      <div className="card">
        {list.loading && <SkeletonTable rows={5} cols={6} />}
        {list.error && <ErrorState error={list.error} onRetry={list.reload} />}
        {!list.loading && list.data?.length === 0 && (
          <EmptyState icon="✓" title={t('stocktake.empty')} hint={t('stocktake.emptyHint')} />
        )}

        {!list.loading && list.data?.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th className="sticky-col">{t('stocktake.period')}</th>
                  <th>{t('common.status')}</th>
                  <th>{t('stocktake.countedLines')}</th>
                  <th>{t('stocktake.totalDiff')}</th>
                  <th>{t('stocktake.createdBy')}</th>
                  <th>{t('stocktake.closedAt')}</th>
                  <th>{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {list.data.map((s) => (
                  <tr
                    key={s._id}
                    className="cursor-pointer"
                    onClick={() => navigate(`/stocktakes/${s._id}`)}
                  >
                    <td className="sticky-col font-semibold">
                      {date(s.from, { dateStyle: 'medium' })} — {date(s.to, { dateStyle: 'medium' })}
                    </td>
                    <td>
                      <span className={s.status === 'closed' ? 'badge-info' : 'badge-low'}>
                        {t(`stocktake.status.${s.status}`)}
                      </span>
                    </td>
                    <td className="tabular-nums">
                      {num(s.countedCount)} / {num(s.linesCount)}
                    </td>
                    <td
                      className={`tabular-nums font-bold ${
                        s.totalDiffValue < 0 ? 'text-bad' : s.totalDiffValue > 0 ? 'text-info' : ''
                      }`}
                    >
                      {money(s.totalDiffValue)}
                    </td>
                    <td>{s.createdBy?.name}</td>
                    <td className="text-muted">{s.closedAt ? date(s.closedAt) : '—'}</td>
                    <td>
                      <button
                        type="button"
                        className="btn-ghost btn-sm text-bad"
                        // الصف كله بيفتح الجرد، فالزرار لازم يوقّف الحدث عنده
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteFor(s);
                        }}
                      >
                        {t('common.delete')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <NewStocktakeDialog
        open={newOpen}
        busy={busy}
        error={actionError}
        onClose={() => {
          setNewOpen(false);
          clearError();
        }}
        onCreate={async (body) => {
          try {
            const st = await run(() => api.post('/stocktakes', body));
            setNewOpen(false);
            navigate(`/stocktakes/${st._id}`);
          } catch {
            /* معروض في النافذة */
          }
        }}
      />

      <ConfirmDialog
        open={!!deleteFor}
        title={t('stocktake.delete')}
        message={
          deleteFor?.status === 'closed' ? t('stocktake.deleteClosedConfirm') : t('stocktake.deleteConfirm')
        }
        confirmLabel={t('common.delete')}
        busy={busy}
        onCancel={() => setDeleteFor(null)}
        onConfirm={async () => {
          try {
            await run(() => api.del(`/stocktakes/${deleteFor._id}`));
            push({ message: t('stocktake.deleted') });
            setDeleteFor(null);
            list.reload();
          } catch {
            setDeleteFor(null);
          }
        }}
      />
    </div>
  );
}

/** بحث بفترة: بيرجّع الجردات اللي اتعملت بين تاريخين */
function SearchBar({ get, setMany }) {
  const { t } = useI18n();
  const [from, setFrom] = useState(get('from'));
  const [to, setTo] = useState(get('to'));
  const active = get('from') || get('to');

  return (
    <div className="card">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="label" htmlFor="qf">
            {t('stocktake.searchFrom')}
          </label>
          <input id="qf" type="date" className="field w-auto" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="qt">
            {t('stocktake.searchTo')}
          </label>
          <input id="qt" type="date" className="field w-auto" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>

        <button
          type="button"
          className="btn-primary btn-sm"
          onClick={() => setMany({ from, to, range: from || to ? 'custom' : '' })}
        >
          {t('common.search')}
        </button>

        {active && (
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => {
              setFrom('');
              setTo('');
              setMany({ from: '', to: '', range: '' });
            }}
          >
            {t('stocktake.searchClear')}
          </button>
        )}

        <p className="text-xs text-muted">{t('stocktake.searchHint')}</p>
      </div>
    </div>
  );
}

/** جرد جديد: الفترة + الخامات اللي هتتعدّ */
function NewStocktakeDialog({ open, busy, error, onClose, onCreate }) {
  const { t, name, qty } = useI18n();
  const ingredients = useApi(open ? '/ingredients' : null, [open], { skip: !open });
  const rows = ingredients.data || [];

  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  // null = كل الخامات (الوضع الافتراضي)، Set = المختار بس
  const [picked, setPicked] = useState(null);

  if (!open) return null;

  const isPicked = (id) => (picked ? picked.has(id) : true);
  const toggle = (id) => {
    const next = new Set(picked ?? rows.map((i) => i._id));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const count = picked ? picked.size : rows.length;

  return (
    <Modal
      open
      onClose={onClose}
      title={t('stocktake.new')}
      footer={
        <>
          <button type="button" className="btn-ghost flex-1" onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn-primary flex-1"
            disabled={busy || !from || !to || count === 0}
            onClick={() =>
              onCreate({
                from,
                to,
                // مابنبعتش القايمة كلها لو هو سايبها زي ما هي
                ...(picked ? { ingredientIds: [...picked] } : {}),
              })
            }
          >
            {busy ? t('common.saving') : t('common.create')}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-muted">{t('stocktake.newHint')}</p>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label" htmlFor="sf">
              {t('filters.from')}
            </label>
            <input id="sf" type="date" className="field" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className="label" htmlFor="st">
              {t('filters.to')}
            </label>
            <input id="st" type="date" className="field" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>

        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="label mb-0">{t('stocktake.pickIngredients')}</span>
            <div className="flex gap-2 text-xs">
              <button type="button" className="text-accent underline" onClick={() => setPicked(null)}>
                {t('stocktake.pickAll')}
              </button>
              <button type="button" className="text-accent underline" onClick={() => setPicked(new Set())}>
                {t('stocktake.pickNone')}
              </button>
            </div>
          </div>

          <div className="max-h-56 overflow-y-auto rounded-xl border border-line">
            <table className="table">
              <tbody>
                {rows.map((i) => (
                  <tr key={i._id}>
                    <td className="w-8">
                      <input type="checkbox" checked={isPicked(i._id)} onChange={() => toggle(i._id)} />
                    </td>
                    <td>{name(i)}</td>
                    <td className="tabular-nums text-muted">{qty(i.currentQty, i.unit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="mt-1 text-xs text-muted">{t('stocktake.pickedCount', { count })}</p>
        </div>

        <InlineError error={error} />
      </div>
    </Modal>
  );
}
