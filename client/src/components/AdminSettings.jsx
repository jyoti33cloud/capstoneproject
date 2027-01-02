import { useEffect, useState } from 'react';
import api from '../api';

const SWITCHES = [
  ['bookings_open', 'Accept new bookings', 'When off, nobody can make a new appointment. Existing ones stay as they are.'],
  ['community_posting', 'Allow community posts', 'When off, users can read the community but not write in it.']
];

export default function AdminSettings() {
  const [settings, setSettings] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/settings').then(({ data }) => setSettings(data.settings))
      .catch((err) => setError(err.response?.data?.error || 'Failed to load settings'));
  }, []);

  function change(key, value) {
    setSaved(false);
    setSettings({ ...settings, [key]: value });
  }

  async function save(e) {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      const { data } = await api.put('/settings', settings);
      setSettings(data.settings);
      setSaved(true);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <h2 className="text-xl font-bold text-slate-900 mb-2">System Settings</h2>
      <p className="text-slate-600 mb-6">Only a main administrator can change these.</p>
      {!settings && !error && <p className="text-slate-600">Loading...</p>}
      {settings && (
        <form onSubmit={save} className="bg-white rounded-2xl p-6 shadow-sm border border-slate-200 max-w-2xl space-y-6">
          {SWITCHES.map(([key, label, note]) => (
            <label key={key} className="flex gap-3 items-start">
              <input type="checkbox" className="mt-1 w-4 h-4" checked={settings[key]} onChange={(e) => change(key, e.target.checked)} />
              <span><span className="block font-semibold text-slate-900">{label}</span><span className="text-sm text-slate-600">{note}</span></span>
            </label>
          ))}
          <label className="block font-semibold text-slate-900">
            Announcement
            <span className="block text-sm font-normal text-slate-600">Shown at the top of the main app pages (Home, Learn, Community, Book, Profile), not in the dashboards. Leave empty for none.</span>
            <textarea
              rows={3} maxLength={300} value={settings.announcement} onChange={(e) => change('announcement', e.target.value)}
              className="w-full mt-2 rounded-lg border border-slate-300 px-3 py-2 font-normal outline-none focus:ring-2 focus:ring-purple-500"
            />
          </label>
          <button disabled={saving} className="px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 font-medium disabled:opacity-60">{saving ? 'Saving...' : 'Save settings'}</button>
          {saved && <span role="status" className="ml-3 text-green-700">Saved</span>}
        </form>
      )}
      {error && <p role="alert" className="text-red-700 mt-4">{error}</p>}
    </div>
  );
}
