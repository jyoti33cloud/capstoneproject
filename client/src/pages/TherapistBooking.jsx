import { useCallback, useEffect, useState } from 'react';
import { CalendarDays, CheckCircle2, Clock } from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';
import Layout from '../components/Layout';
import { useAuth } from '../context/AuthContext';
import { useLang } from '../context/LangContext';
import api from '../api';
import { TherapistHeading } from './Therapists';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// Without a time zone, so that the day is the same everywhere.
export const showDate = (date) =>
  new Date(`${date}T00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

function Section({ title, children }) {
  return (
    <section className="bg-white rounded-2xl p-4 shadow-card mb-4">
      <h2 className="font-semibold text-slate-900 mb-2">{title}</h2>
      {children}
    </section>
  );
}

export default function TherapistBooking() {
  const { id } = useParams();
  const { t } = useLang();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [therapist, setTherapist] = useState(null);
  const [days, setDays] = useState([]);
  const [date, setDate] = useState(null);
  const [time, setTime] = useState(null);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [missing, setMissing] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const isParent = user?.role === 'parent';

  const loadSlots = useCallback(async () => {
    const { data } = await api.get(`/therapists/directory/${id}/slots`, { params: { days: 28 } });
    setDays(data.days);
    setDate((chosen) => (data.days.some((day) => day.date === chosen) ? chosen : data.days[0]?.date ?? null));
    setTime(null);
  }, [id]);

  useEffect(() => {
    let current = true;
    (async () => {
      try {
        const { data } = await api.get(`/therapists/directory/${id}`);
        if (current) setTherapist(data.therapist);
        await loadSlots();
      } catch (err) {
        if (current) setMissing(err.response?.status === 404 ? t('therapist_unavailable') : t('could_not_load'));
      }
    })();
    return () => { current = false; };
  }, [id]); // eslint-disable-line

  async function send() {
    setSending(true);
    setError('');
    try {
      await api.post('/appointments/request', {
        therapist_id: Number(id), appointment_date: date, start_time: time, notes: notes.trim() || null
      });
      setSent(true);
    } catch (err) {
      setError(err.response?.data?.error || t('could_not_send'));
      // Someone else may have taken the time meanwhile.
      if (err.response?.status === 409) await loadSlots().catch(() => {});
    } finally {
      setSending(false);
    }
  }

  if (missing) return <Layout><p role="alert" className="text-center text-slate-600 py-10">{missing}</p></Layout>;
  if (!therapist) return <Layout><p className="text-center text-slate-400 py-10">{t('loading')}</p></Layout>;

  if (sent) {
    return (
      <Layout>
        <div className="bg-white rounded-3xl p-8 text-center shadow-card">
          <CheckCircle2 size={48} className="text-green-600 mx-auto mb-4" />
          <h1 className="text-lg font-bold text-slate-900">{t('request_sent')}</h1>
          <p className="text-slate-600 mt-2">{therapist.name} · {showDate(date)} · {time}</p>
          <p className="text-slate-600 text-sm mt-2">{t('request_sent_sub')}</p>
          <button onClick={() => navigate('/profile')} className="w-full mt-6 bg-brand-700 hover:bg-brand-800 text-white rounded-xl py-3 font-semibold">
            {t('my_appointments')}
          </button>
          <button onClick={() => navigate(`/messages/${id}`)} className="w-full mt-3 border border-slate-300 text-slate-700 rounded-xl py-3 font-semibold">
            {t('message_therapist')}
          </button>
        </div>
      </Layout>
    );
  }

  const slots = days.find((day) => day.date === date)?.slots || [];
  const choice = (active) => `rounded-xl border-2 font-semibold transition ${
    active ? 'border-green-500 bg-green-50 text-slate-900' : 'border-slate-200 bg-white text-slate-700'}`;

  return (
    <Layout>
      <div className="bg-white rounded-2xl p-4 shadow-card mb-4">
        <TherapistHeading therapist={therapist} />
        {therapist.bio && <p className="text-slate-700 mt-4 whitespace-pre-line">{therapist.bio}</p>}
        <dl className="grid grid-cols-3 gap-3 mt-4 text-sm">
          <div><dt className="text-slate-500">{t('experience')}</dt><dd className="font-medium">{t('years', { n: therapist.years_experience })}</dd></div>
          <div><dt className="text-slate-500">{t('languages')}</dt><dd className="font-medium">{therapist.languages}</dd></div>
          {Number(therapist.consultation_fee) > 0 && (
            <div><dt className="text-slate-500">{t('fee')}</dt><dd className="font-medium">Rs. {Number(therapist.consultation_fee)}</dd></div>
          )}
        </dl>
      </div>

      {therapist.qualifications.length > 0 && (
        <Section title={t('qualifications')}>
          <ul className="space-y-2">
            {therapist.qualifications.map((item, index) => (
              <li key={index}>
                <p className="font-medium text-slate-800">{item.title}</p>
                <p className="text-sm text-slate-500">{[item.issuing_organization, item.year].filter(Boolean).join(', ')}</p>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {therapist.services.length > 0 && (
        <Section title={t('services')}>
          <ul className="space-y-2">
            {therapist.services.map((item, index) => (
              <li key={index}>
                <p className="font-medium text-slate-800">{item.service_name}{item.price_range && ` · ${item.price_range}`}</p>
                {item.description && <p className="text-sm text-slate-500">{item.description}</p>}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {therapist.availability.length > 0 && (
        <Section title={t('weekly_hours')}>
          <ul className="text-sm text-slate-700 space-y-1">
            {therapist.availability.map((item) => (
              <li key={item.day_of_week} className="flex justify-between">
                <span>{t(`day_${DAYS[item.day_of_week]}`)}</span><span>{item.start_time}–{item.end_time}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {isParent && days.length === 0 && (
        <p className="text-center text-slate-600 bg-white rounded-2xl p-6 shadow-card">{t('no_free_times')}</p>
      )}

      {isParent && days.length > 0 && (
        <>
          <h2 className="flex items-center gap-2 text-green-700 font-semibold mb-3 mt-6"><CalendarDays size={20} /> {t('pick_date')}</h2>
          <div className="flex gap-2 overflow-x-auto pb-2 mb-4">
            {days.map((day) => (
              <button
                key={day.date}
                onClick={() => { setDate(day.date); setTime(null); }}
                aria-pressed={day.date === date}
                className={`flex-none px-4 py-3 text-sm ${choice(day.date === date)}`}
              >
                {showDate(day.date)}
              </button>
            ))}
          </div>

          <h2 className="flex items-center gap-2 text-green-700 font-semibold mb-1"><Clock size={20} /> {t('select_time')}</h2>
          <p className="text-xs text-slate-500 mb-3">{t('nepal_time')}</p>
          <div className="grid grid-cols-3 gap-2 mb-6">
            {slots.map((slot) => (
              <button
                key={slot.start_time}
                onClick={() => setTime(slot.start_time)}
                aria-pressed={slot.start_time === time}
                className={`py-3 ${choice(slot.start_time === time)}`}
              >
                {slot.start_time}
              </button>
            ))}
          </div>

          <label className="block text-sm font-medium text-slate-700 mb-2" htmlFor="booking-note">{t('booking_note')}</label>
          <textarea
            id="booking-note" rows="3" maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)}
            className="w-full bg-white rounded-xl border border-slate-200 px-4 py-3 mb-4 outline-none focus:ring-2 focus:ring-brand-500"
          />
          {error && <p role="alert" className="text-rose-600 text-sm mb-3">{error}</p>}
          <button
            onClick={send}
            disabled={sending || !date || !time}
            className="w-full bg-brand-700 hover:bg-brand-800 text-white rounded-2xl py-4 font-semibold disabled:opacity-60 transition"
          >
            {t('request_appointment')}
          </button>
        </>
      )}
    </Layout>
  );
}
