import { BadgeCheck, ChevronRight } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useLang } from '../context/LangContext';

// Leads from the specialist directory to the therapists registered with Asha.
export default function RegisteredTherapistsLink() {
  const { t } = useLang();
  return (
    <Link to="/therapists" className="flex items-center gap-3 bg-green-50 border border-green-200 rounded-2xl p-4 mb-5 hover:bg-green-100 transition">
      <BadgeCheck size={28} className="text-green-700 flex-none" />
      <span className="flex-1">
        <span className="block font-semibold text-slate-900">{t('therapists_title')}</span>
        <span className="block text-sm text-slate-600">{t('therapists_sub')}</span>
      </span>
      <ChevronRight size={20} className="text-slate-500 flex-none" />
    </Link>
  );
}
