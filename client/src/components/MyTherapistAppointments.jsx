import { useEffect, useState } from 'react';
import { MessageCircle } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useLang } from '../context/LangContext';
import api from '../api';
import { showDate } from '../pages/TherapistBooking';
import AppointmentHistory, { ChangeText } from './AppointmentHistory';

const COLORS = {
  confirmed: 'bg-green-100 text-green-800', completed: 'bg-blue-100 text-blue-800', cancelled: 'bg-slate-200 text-slate-700'
};

// A parent's appointments with registered therapists.
export default function MyTherapistAppointments() {
  const { t } = useLang();
  const navigate = useNavigate();
  const [appointments, setAppointments] = useState(null);
  const [error, setError] = useState('');

  async function load() {
    try {
      const { data } = await api.get('/appointments/parent');
      setAppointments(data.appointments);
    } catch {
      setError(t('could_not_load'));
    }
  }

  useEffect(() => { load(); }, []); // eslint-disable-line

  async function cancel(id) {
    if (!window.confirm(t('cancel_question'))) return;
    setError('');
    try {
      await api.put(`/appointments/${id}/status`, { status: 'cancelled' });
    } catch (err) {
      setError(err.response?.data?.error || t('could_not_send'));
    }
    load();
  }

  async function answer(id, proposalId, approve) {
    setError('');
    try {
      await api.put(`/appointments/${id}/proposed-change`, { proposal_id: proposalId, approve });
    } catch (err) {
      setError(err.response?.data?.error || t('could_not_send'));
    }
    load();
  }

  if (!error && !appointments?.length) return null;

  return (
    <section className="mb-8">
      <h2 className="font-bold text-slate-900 mb-3">{t('therapist_appointments')}</h2>
      {error && <p role="alert" className="text-rose-600 text-sm mb-3">{error}</p>}
      <ul className="space-y-3">
        {appointments?.map((item) => {
          // Everything that is not decided yet is waiting for the therapist.
          const status = COLORS[item.status] ? item.status : 'requested';
          const { pending_change: proposal, last_change: last } = item;
          return (
            <li key={item.id} className="bg-white rounded-2xl p-4 shadow-card">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-semibold text-slate-900">{item.therapist_name}</p>
                  <p className="text-sm text-brand-600 font-medium mt-1">{showDate(item.date)} · {item.start_time.slice(0, 5)}–{item.end_time.slice(0, 5)}</p>
                </div>
                <span className={`flex-none px-3 py-1 rounded-full text-xs font-semibold ${COLORS[status] || 'bg-yellow-100 text-yellow-800'}`}>
                  {t(`status_${status}`)}
                </span>
              </div>
              {status === 'cancelled' && item.cancellation_reason && (
                <p className="text-sm text-slate-500 mt-2">{item.cancellation_reason}</p>
              )}
              {status === 'requested' && item.expires_at && (
                <p className="text-sm text-slate-500 mt-2">
                  {t('answer_by', { time: new Date(item.expires_at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) })}
                </p>
              )}
              {last?.action === 'MOVED' && last.by === 'therapist' && ['requested', 'confirmed'].includes(status) && (
                <p className="text-sm text-slate-700 bg-blue-50 rounded-lg p-3 mt-3">{t('moved_by_therapist')}<br /><ChangeText change={last} /></p>
              )}
              {proposal && (
                <div className="text-sm bg-amber-50 border border-amber-200 rounded-lg p-3 mt-3">
                  <p className="font-semibold text-slate-900">{t('proposal_title')}</p>
                  <p className="my-1"><ChangeText change={proposal} /></p>
                  <p className="text-slate-600">
                    {t('proposal_note')}{proposal.from.therapist_id !== proposal.to.therapist_id && ` ${t('proposal_new_therapist')}`}
                  </p>
                  <div className="flex gap-2 mt-3">
                    <button onClick={() => answer(item.id, proposal.id, true)} className="px-4 py-2 rounded-lg bg-brand-600 text-white font-medium">{t('approve')}</button>
                    <button onClick={() => answer(item.id, proposal.id, false)} className="px-4 py-2 rounded-lg border border-slate-300 bg-white font-medium text-slate-700">{t('decline')}</button>
                  </div>
                </div>
              )}
              <div className="flex gap-2 mt-3">
                <button onClick={() => navigate(`/messages/${item.therapist_id}`)} className="flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-300 text-sm font-medium text-slate-700">
                  <MessageCircle size={16} /> {t('message')}
                  {item.unread_messages > 0 && (
                    <span className="bg-rose-600 text-white rounded-full px-2 text-xs">{t('unread', { n: item.unread_messages })}</span>
                  )}
                </button>
                {['requested', 'confirmed'].includes(status) && (
                  <button onClick={() => cancel(item.id)} className="px-4 py-2 rounded-lg border border-rose-200 text-sm font-medium text-rose-600">
                    {t('cancel_appointment')}
                  </button>
                )}
              </div>
              <AppointmentHistory id={item.id} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
