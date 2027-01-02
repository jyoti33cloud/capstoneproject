import { useEffect, useState } from 'react';
import { Megaphone } from 'lucide-react';
import api from '../api';

const MAX_AGE = 5 * 60 * 1000;
let cached = { text: '', at: 0 }; // Every page shows this, so it is not loaded for each of them

// The message a main administrator has written in System Settings.
export default function Announcement() {
  const [text, setText] = useState(cached.text);

  useEffect(() => {
    if (Date.now() - cached.at < MAX_AGE) return;
    api.get('/settings').then(({ data }) => {
      cached = { text: data.settings.announcement, at: Date.now() };
      setText(cached.text);
    }).catch(() => {});
  }, []);

  if (!text) return null;
  return (
    <p className="flex gap-3 bg-blue-50 border border-blue-200 rounded-2xl p-4 mb-5 text-sm text-slate-900">
      <Megaphone size={18} className="text-brand-600 flex-none" />
      <span className="min-w-0 whitespace-pre-wrap break-words">{text}</span>
    </p>
  );
}
