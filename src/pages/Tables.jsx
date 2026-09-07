import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useI18n } from '../i18n/index.jsx';
import { useAuth } from '../auth/AuthContext.jsx';
import { useApi, useAction } from '../hooks/useApi.js';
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
import { api } from '../api/client.js';

/** بيحدّث نفسه كل نص دقيقة عشان مدة الجلسة تفضل صح */
function useTicker(ms = 30000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

export default function Tables() {
  const { t, money, duration, num } = useI18n();
  const { isManager } = useAuth();
  const navigate = useNavigate();
  const now = useTicker();
  const { push } = useToast();
  const { run, busy, error: actionError, clearError } = useAction();

  const { data, loading, error, reload } = useApi('/tables?active=all');
  const [manageOpen, setManageOpen] = useState(false);
  const [disableFor, setDisableFor] = useState(null);
  const [picked, setPicked] = useState([]);
  const [mergeConfirm, setMergeConfirm] = useState(false);

  const active = useMemo(() => (data || []).filter((x) => x.active !== false), [data]);
  const disabled = useMemo(() => (data || []).filter((x) => x.active === false), [data]);

  const minutesOf = (iso) => (iso ? Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000)) : null);
  const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  /** يفتح فاتورة جديدة أو يروح على المفتوحة (حتى لو الطاولة مدموجة) */
  const openTable = async (table) => {
    clearError();
    try {
      const id = table.openOrder?._id || (await run(() => api.post('/orders', { tableId: table._id })))._id;
      navigate(`/orders/${id}`);
    } catch {
      /* الخطأ بيتعرض فوق الجدول */
    }
  };

  /**
   * دمج المحدّد على فاتورة واحدة.
   * بنبدأ من الطاولة اللي عليها فاتورة مفتوحة لو فيه واحدة — عشان أصنافها
   * ما تتنقلش من غير داعي؛ ولو كلهم فاضيين بنفتح فاتورة على الأولى.
   */
  const mergePicked = async () => {
    clearError();
    try {
      const chosen = active.filter((x) => picked.includes(String(x._id)));
      const withBill = chosen.find((x) => x.openOrder);
      const primary = withBill || chosen[0];

      const orderId =
        primary.openOrder?._id || (await run(() => api.post('/orders', { tableId: primary._id })))._id;

      const rest = chosen.filter((x) => String(x._id) !== String(primary._id)).map((x) => x._id);
      if (rest.length) await run(() => api.post(`/orders/${orderId}/merge`, { tableIds: rest }));

      setPicked([]);
      setMergeConfirm(false);
      navigate(`/orders/${orderId}`);
    } catch {
      setMergeConfirm(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader title={t('tables.title')} subtitle={t('tables.mergeSelectHint')}>
        {isManager && (
          <button type="button" className="btn-ghost btn-sm" onClick={() => setManageOpen(true)}>
            {t('tables.manage')}
          </button>
        )}
      </PageHeader>

      <InlineError error={actionError} />
      {error && <ErrorState error={error} onRetry={reload} />}

      {/* شريط الدمج — بيظهر أول ما تحدّد طاولتين */}
      {picked.length > 0 && (
        <div className="sticky top-16 z-20 flex flex-wrap items-center gap-3 rounded-2xl border border-accent/40 bg-accent/10 p-3">
          <span className="text-sm font-semibold">
            {t('tables.selected', { n: num(picked.length) })}
          </span>
          <span className="flex-1" />
          <button type="button" className="btn-ghost btn-sm" onClick={() => setPicked([])}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={busy || picked.length < 2}
            onClick={() => setMergeConfirm(true)}
          >
            {t('tables.mergeSelected')}
          </button>
        </div>
      )}

      <div className="card">
        {loading && <SkeletonTable rows={8} cols={6} />}

        {!loading && !error && active.length === 0 && (
          <EmptyState icon="▦" title={t('tables.empty')} hint={t('tables.emptyHint')} />
        )}

        {!loading && active.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th className="sticky-col w-10">
                    {/* تحديد الكل — مفيد لما تدمج ركن كامل */}
                    <input
                      type="checkbox"
                      aria-label={t('common.all')}
                      checked={picked.length > 0 && picked.length === active.length}
                      onChange={(e) => setPicked(e.target.checked ? active.map((x) => String(x._id)) : [])}
                    />
                  </th>
                  <th>{t('tables.table')}</th>
                  <th>{t('common.status')}</th>
                  <th>{t('tables.seats')}</th>
                  <th>{t('tables.currentTotal')}</th>
                  <th>{t('tables.itemsCount')}</th>
                  <th>{t('tables.sessionTime')}</th>
                  <th>{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {active.map((tb) => {
                  const open = tb.openOrder;
                  const checked = picked.includes(String(tb._id));
                  return (
                    <tr key={tb._id} className={checked ? 'bg-accent/10' : open ? 'bg-warn-soft' : ''}>
                      <td className="sticky-col">
                        <input
                          type="checkbox"
                          aria-label={`${t('tables.table')} ${tb.number}`}
                          checked={checked}
                          onChange={() => toggle(String(tb._id))}
                        />
                      </td>

                      <td>
                        <span className="text-base font-bold tabular-nums">{num(tb.number)}</span>
                        {tb.name && <span className="ms-2 text-xs text-muted">{tb.name}</span>}
                      </td>

                      <td>
                        {open ? (
                          <span className={tb.isMerged ? 'badge-info' : 'badge-low'}>
                            {tb.isMerged ? t('tables.merged') : t('tables.busy')}
                          </span>
                        ) : (
                          <span className="badge-ok">{t('tables.free')}</span>
                        )}
                      </td>

                      <td className="tabular-nums text-muted">{num(tb.seats)}</td>
                      <td className="tabular-nums font-bold">{open ? money(open.total) : '—'}</td>
                      <td className="tabular-nums text-muted">{open ? num(open.itemsCount) : '—'}</td>
                      <td className="tabular-nums text-muted">
                        {open ? duration(minutesOf(open.openedAt)) : '—'}
                      </td>

                      <td>
                        <div className="flex flex-wrap gap-1">
                          <button
                            type="button"
                            className={open ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'}
                            disabled={busy}
                            onClick={() => openTable(tb)}
                          >
                            {open ? t('tables.goToOrder') : t('tables.openTable')}
                          </button>
                          {isManager && !open && (
                            <button
                              type="button"
                              className="btn-ghost btn-sm text-bad"
                              onClick={() => setDisableFor(tb)}
                            >
                              {t('common.delete')}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* الطاولات المعطّلة — عشان ما تختفيش من غير ما تعرف فين راحت */}
      {isManager && disabled.length > 0 && (
        <div className="card">
          <h2 className="mb-1 text-sm font-bold">{t('tables.disabledTables')}</h2>
          <p className="mb-3 text-xs text-muted">{t('tables.disabledHint')}</p>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th className="sticky-col">{t('tables.table')}</th>
                  <th>{t('tables.seats')}</th>
                  <th>{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {disabled.map((tb) => (
                  <tr key={tb._id} className="opacity-70">
                    <td className="sticky-col font-bold tabular-nums">{num(tb.number)}</td>
                    <td className="tabular-nums text-muted">{num(tb.seats)}</td>
                    <td>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={busy}
                        onClick={async () => {
                          try {
                            await run(() => api.patch(`/tables/${tb._id}`, { active: true }));
                            push({ message: t('tables.restored', { number: num(tb.number) }) });
                            reload();
                          } catch {
                            /* معروض فوق */
                          }
                        }}
                      >
                        {t('tables.restore')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ManageTablesDialog
        open={manageOpen}
        current={active.length}
        busy={busy}
        error={actionError}
        onClose={() => {
          setManageOpen(false);
          clearError();
        }}
        onDone={(msg) => {
          if (msg) push({ message: msg });
          reload();
        }}
        run={run}
      />

      <ConfirmDialog
        open={mergeConfirm}
        title={t('tables.merge')}
        message={t('tables.mergeConfirm')}
        confirmLabel={t('tables.merge')}
        danger={false}
        busy={busy}
        onCancel={() => setMergeConfirm(false)}
        onConfirm={mergePicked}
      />

      <ConfirmDialog
        open={!!disableFor}
        message={t('tables.disableConfirm', { number: disableFor ? num(disableFor.number) : '' })}
        busy={busy}
        onCancel={() => setDisableFor(null)}
        onConfirm={async () => {
          try {
            await run(() => api.del(`/tables/${disableFor._id}`));
            setDisableFor(null);
            reload();
          } catch {
            setDisableFor(null);
          }
        }}
      />
    </div>
  );
}

/** إدارة عدد الطاولات — إضافة واحدة، أو ظبط العدد الإجمالي مرة واحدة */
function ManageTablesDialog({ open, current, busy, error, onClose, onDone, run }) {
  const { t, num } = useI18n();
  const [count, setCount] = useState('');
  const [seats, setSeats] = useState('4');

  useEffect(() => {
    if (open) setCount(String(current));
  }, [open, current]);

  if (!open) return null;

  return (
    <Modal
      open
      onClose={onClose}
      title={t('tables.manage')}
      footer={
        <button type="button" className="btn-ghost w-full" onClick={onClose} disabled={busy}>
          {t('common.close')}
        </button>
      }
    >
      <div className="space-y-5">
        <p className="rounded-xl bg-surface2 p-3 text-xs text-muted">
          {t('tables.currentCount', { n: num(current) })}
        </p>

        <div>
          <span className="label">{t('tables.setCount')}</span>
          <p className="mb-2 text-xs text-muted">{t('tables.setCountHint')}</p>
          <div className="flex gap-2">
            <input
              type="number"
              min="0"
              max="500"
              inputMode="numeric"
              className="field tabular-nums"
              value={count}
              onChange={(e) => setCount(e.target.value)}
            />
            <button
              type="button"
              className="btn-primary shrink-0"
              disabled={busy || count === ''}
              onClick={async () => {
                try {
                  const r = await run(() => api.post('/tables/set-count', { count: Number(count) }));
                  let msg = t('tables.countChanged', { added: num(r.added), disabled: num(r.disabled) });
                  if (r.skippedBusy?.length) {
                    msg += ' · ' + t('tables.busySkipped', { numbers: r.skippedBusy.join(', ') });
                  }
                  onDone(msg);
                } catch {
                  /* معروض تحت */
                }
              }}
            >
              {t('tables.setCountApply')}
            </button>
          </div>
        </div>

        <div className="border-t border-line pt-4">
          <span className="label">{t('tables.addTable')}</span>
          <div className="flex gap-2">
            <input
              type="number"
              min="1"
              inputMode="numeric"
              className="field tabular-nums"
              placeholder={t('tables.seats')}
              value={seats}
              onChange={(e) => setSeats(e.target.value)}
            />
            <button
              type="button"
              className="btn-ghost shrink-0"
              disabled={busy}
              onClick={async () => {
                try {
                  await run(() => api.post('/tables', { seats: Number(seats) || 4 }));
                  onDone();
                } catch {
                  /* معروض تحت */
                }
              }}
            >
              {t('common.add')}
            </button>
          </div>
        </div>

        <InlineError error={error} />
      </div>
    </Modal>
  );
}
