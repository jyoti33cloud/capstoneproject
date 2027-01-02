import { useEffect, useState } from 'react';
import api from '../api';

const ROLES = { parent: 'Parents', therapist: 'Therapists', organization_admin: 'Organization admins', admin: 'Admins' };
const CHARTS = [
  ['users', 'New users'], ['therapist_bookings', 'Appointments with therapists'],
  ['specialist_bookings', 'Bookings from the specialist directory'], ['posts', 'Community posts']
];

const monthName = (month, options) => new Date(`${month}-01T00:00:00`).toLocaleDateString('en', options);

function Card({ title, children }) {
  return (
    <section className="bg-white rounded-2xl p-6 shadow-sm border border-slate-200">
      <h3 className="font-bold text-slate-900 mb-4">{title}</h3>
      {children}
    </section>
  );
}

// One bar per month with its number above it, so no colour or hovering is needed to read it.
function MonthlyChart({ months, field }) {
  const most = Math.max(1, ...months.map((m) => m[field]));
  return (
    <ul className="flex items-end justify-between gap-2">
      {months.map((m) => (
        <li key={m.month} className="flex-1 text-center" title={`${monthName(m.month, { month: 'long', year: 'numeric' })}: ${m[field]}`}>
          <span className="block text-sm font-semibold text-slate-900 tabular-nums">{m[field].toLocaleString()}</span>
          <span className="h-28 flex items-end justify-center border-b border-slate-300 mt-1">
            <span className="w-6 rounded-t bg-purple-600" style={{ height: `${(m[field] / most) * 100}%` }} />
          </span>
          <span className="block text-xs text-slate-500 mt-1">{monthName(m.month, { month: 'short' })}</span>
        </li>
      ))}
    </ul>
  );
}

function Breakdown({ items }) {
  const rows = items.map((item) => ({ ...item, count: Number(item.count) })).sort((a, b) => b.count - a.count);
  const most = Math.max(1, ...rows.map((row) => row.count));
  if (!rows.length) return <p className="text-slate-600 text-sm">Nothing yet</p>;
  return (
    <ul className="space-y-3">
      {rows.map(({ label, count }) => (
        <li key={label} title={`${label}: ${count}`}>
          <span className="flex justify-between text-sm"><span className="text-slate-600">{label}</span><strong className="tabular-nums">{count.toLocaleString()}</strong></span>
          <span className="block h-2 mt-1"><span className="block h-full rounded-r bg-purple-600" style={{ width: `${(count / most) * 100}%` }} /></span>
        </li>
      ))}
    </ul>
  );
}

export default function AdminAnalytics() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    Promise.all(['monthly', 'users-breakdown', 'appointments-by-status'].map((name) => api.get(`/admin/dashboard/${name}`)))
      .then(([monthly, users, appointments]) => setData({
        months: monthly.data.months,
        users: users.data.breakdown.map(({ role, count }) => ({ label: ROLES[role] || role || 'No role', count })),
        appointments: appointments.data.breakdown.map(({ status, count }) => ({ label: status[0].toUpperCase() + status.slice(1), count }))
      }))
      .catch((err) => setError(err.response?.data?.error || 'Failed to load analytics'));
  }, []);

  return (
    <div>
      <h2 className="text-xl font-bold text-slate-900 mb-2">Analytics & Reports</h2>
      <p className="text-slate-600 mb-6">New records per month over the last six months. This month is not finished yet.</p>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {!data && !error && <p className="text-slate-600">Loading...</p>}
      {data && (
        <div className="grid lg:grid-cols-2 gap-6">
          {CHARTS.map(([field, title]) => <Card key={field} title={title}><MonthlyChart months={data.months} field={field} /></Card>)}
          <Card title="All users by role"><Breakdown items={data.users} /></Card>
          <Card title="Therapist appointments by status"><Breakdown items={data.appointments} /></Card>
        </div>
      )}
    </div>
  );
}
