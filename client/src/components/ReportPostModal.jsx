import { useState } from 'react';
import { useLang } from '../context/LangContext';
import api from '../api';

const REASONS = ['spam', 'abuse', 'misinformation', 'privacy', 'other'];

export default function ReportPostModal({ post, onClose }) {
  const { t } = useLang();
  const [form, setForm] = useState({ reason: 'spam', description: '' });
  const [state, setState] = useState('open'); // open, sending or sent
  const [error, setError] = useState('');

  async function submit(e) {
    e.preventDefault();
    setState('sending');
    setError('');
    try {
      await api.post(`/community/posts/${post.id}/report`, form);
      setState('sent');
    } catch (err) {
      setError(err.response?.data?.error || t('could_not_send'));
      setState('open');
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-end sm:items-center justify-center p-4">
      <div role="dialog" aria-modal="true" aria-label={t('report_post')} className="bg-white rounded-2xl w-full max-w-md p-6">
        <h3 className="text-lg font-bold mb-4">{t('report_post')}</h3>
        {state === 'sent' ? (
          <>
            <p role="status" className="text-slate-700 mb-4">{t('report_sent')}</p>
            <button onClick={onClose} className="w-full border border-slate-300 rounded-xl py-3 font-semibold">{t('close')}</button>
          </>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <select
              aria-label={t('report_post')} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })}
              className="w-full rounded-xl border border-slate-200 px-4 py-3"
            >
              {REASONS.map((reason) => <option key={reason} value={reason}>{t(`reason_${reason}`)}</option>)}
            </select>
            <textarea
              rows={3} maxLength={1000} placeholder={t('report_details')} aria-label={t('report_details')} value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              className="w-full rounded-xl border border-slate-200 px-4 py-3"
            />
            {error && <p role="alert" className="text-rose-600 text-sm">{error}</p>}
            <div className="flex gap-3">
              <button type="button" onClick={onClose} className="flex-1 border border-slate-300 rounded-xl py-3 font-semibold">{t('close')}</button>
              <button disabled={state === 'sending'} className="flex-1 bg-brand-700 text-white rounded-xl py-3 font-semibold disabled:opacity-60">{t('report_send')}</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
