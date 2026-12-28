import { useEffect, useState } from 'react';
import { BadgeCheck, Building2, Search, User } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import Layout from '../components/Layout';
import { useLang } from '../context/LangContext';
import api from '../api';
import { avatarSrc } from '../utils/avatar';

export function TherapistHeading({ therapist: person }) {
  const { t } = useLang();
  return (
    <div className="flex gap-4">
      {person.avatar_url ? (
        <img src={avatarSrc(person.avatar_url)} alt="" className="w-16 h-16 rounded-xl object-cover flex-none" />
      ) : (
        <span className="w-16 h-16 rounded-xl bg-slate-200 flex items-center justify-center flex-none">
          <User size={28} className="text-slate-400" />
        </span>
      )}
      <div className="flex-1 min-w-0">
        <h3 className="font-bold text-slate-900">{person.name}</h3>
        <p className="flex items-center gap-1 text-sm font-medium text-green-700">
          <BadgeCheck size={16} /> {t('verified_therapist')}
        </p>
        {person.specializations && <p className="text-sm text-slate-700 mt-1">{person.specializations}</p>}
        {person.organization_name && (
          <p className="flex items-center gap-1 text-sm text-slate-500 mt-1">
            <Building2 size={14} /> {[person.organization_name, person.organization_city].filter(Boolean).join(', ')}
          </p>
        )}
      </div>
    </div>
  );
}

export default function Therapists() {
  const { t } = useLang();
  const navigate = useNavigate();
  const [therapists, setTherapists] = useState([]);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true; // An older, slower answer must not replace a newer one
    const id = setTimeout(async () => {
      setLoading(true);
      try {
        const { data } = await api.get('/therapists/directory', { params: { q } });
        if (current) { setTherapists(data.therapists); setFailed(false); }
      } catch {
        if (current) setFailed(true);
      } finally {
        if (current) setLoading(false);
      }
    }, 250);
    return () => { current = false; clearTimeout(id); };
  }, [q]);

  return (
    <Layout>
      <h1 className="text-xl font-semibold text-slate-900">{t('therapists_title')}</h1>
      <p className="text-slate-600 text-sm mt-1 mb-5">{t('therapists_sub')}</p>

      <div className="relative mb-5">
        <Search size={20} className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t('therapists_search')}
          aria-label={t('therapists_search')}
          className="w-full bg-white rounded-2xl pl-12 pr-4 py-3.5 border border-slate-200 outline-none focus:ring-2 focus:ring-brand-500 focus:border-brand-500 shadow-sm"
        />
      </div>

      {failed ? (
        <p role="alert" className="text-center text-rose-600 py-8">{t('could_not_load')}</p>
      ) : loading ? (
        <p className="text-center text-slate-400 py-8">{t('loading')}</p>
      ) : therapists.length === 0 ? (
        <p className="text-center text-slate-500 py-8">{t('no_therapists')}</p>
      ) : (
        <div className="space-y-4">
          {therapists.map((person) => (
            <article key={person.id} className="bg-white rounded-2xl p-4 shadow-card">
              <TherapistHeading therapist={person} />
              <button
                onClick={() => navigate(`/therapists/${person.id}`)}
                className="w-full mt-4 bg-brand-700 hover:bg-brand-800 text-white rounded-xl py-3 font-semibold transition"
              >
                {t('view_and_book')}
              </button>
            </article>
          ))}
        </div>
      )}
    </Layout>
  );
}
