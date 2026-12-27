import { useState } from 'react';
import { useLang } from '../context/LangContext';
import api from '../api';
import { showDate } from '../pages/TherapistBooking';

const showPlace = ({ date, start, end, therapist_name: name }, withName) =>
  `${showDate(date)}, ${start}–${end}${withName && name ? ` · ${name}` : ''}`;

// "old time → new time", with the therapists' names if that is what changes.
export function ChangeText({ change: { from, to } }) {
  if (!from || !to) return null;
  const names = from.therapist_id !== to.therapist_id;
  return <span><s className="text-slate-500">{showPlace(from, names)}</s> → <strong>{showPlace(to, names)}</strong></span>;
}

// Everything that happened to an appointment, loaded when it is opened.
export default function AppointmentHistory({ id }) {
  const { t } = useLang();
  const [events, setEvents] = useState(null);
  const [failed, setFailed] = useState(false);

  async function load(e) {
    if (!e.currentTarget.open) return;
    try {
      const { data } = await api.get(`/appointments/${id}/history`);
      setEvents(data.history);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }

  return (
    <details onToggle={load} className="text-sm text-slate-600 mt-3">
      <summary className="cursor-pointer font-medium">{t('history')}</summary>
      {failed && <p role="alert" className="text-rose-600 mt-2">{t('could_not_load')}</p>}
      {events?.length === 0 && <p className="mt-2">{t('no_history')}</p>}
      <ul className="mt-2 space-y-2">
        {events?.map((event) => (
          <li key={event.id}>
            <p>
              <span className="text-slate-500">{new Date(event.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
              {' · '}{t(`by_${event.by}`)}: {t(`change_${event.action}`)}
            </p>
            <ChangeText change={event} />
          </li>
        ))}
      </ul>
    </details>
  );
}
