import { useCallback, useEffect, useState } from 'react';
import { Send } from 'lucide-react';
import { useParams } from 'react-router-dom';
import Layout from '../components/Layout';
import { useAuth } from '../context/AuthContext';
import { useLang } from '../context/LangContext';
import api from '../api';

// Messages with one person. The API allows writing only between a parent and a
// therapist who share an appointment.
export default function Conversation() {
  const { userId } = useParams();
  const { user } = useAuth();
  const { t } = useLang();
  const [messages, setMessages] = useState(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    try {
      const { data } = await api.get(`/messages/conversation/${userId}`);
      setMessages(data.messages);
    } catch {
      setMessages((earlier) => earlier || []);
      setError(t('could_not_load'));
    }
  }, [userId]); // eslint-disable-line

  useEffect(() => { load(); }, [load]);

  async function send(event) {
    event.preventDefault();
    if (!text.trim()) return;
    setSending(true);
    setError('');
    try {
      await api.post('/messages/send', { receiver_id: Number(userId), content: text.trim() });
      setText('');
      await load();
    } catch (err) {
      setError(err.response?.data?.error || t('could_not_send'));
    } finally {
      setSending(false);
    }
  }

  const name = messages?.find((message) => message.other_user_name)?.other_user_name;

  return (
    <Layout>
      <h1 className="text-xl font-semibold text-slate-900 mb-4">{name || t('messages')}</h1>
      {!messages && <p className="text-center text-slate-400 py-8">{t('loading')}</p>}
      {messages?.length === 0 && <p className="text-center text-slate-500 py-8">{t('no_messages')}</p>}
      <ul className="space-y-3 mb-5">
        {messages?.map((message) => {
          const mine = message.sender_id === user.id;
          return (
            <li key={message.id} className={`max-w-[85%] w-fit rounded-2xl px-4 py-3 shadow-sm ${mine ? 'ml-auto bg-brand-700 text-white' : 'bg-white text-slate-800'}`}>
              <p className="whitespace-pre-line break-words">{message.content}</p>
              <p className={`text-xs mt-1 ${mine ? 'text-white/80' : 'text-slate-500'}`}>{new Date(message.created_at).toLocaleString()}</p>
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="text-rose-600 text-sm mb-3">{error}</p>}
      <form onSubmit={send} className="flex gap-2">
        <textarea
          rows="2" value={text} onChange={(e) => setText(e.target.value)} aria-label={t('write_message')} placeholder={t('write_message')}
          className="flex-1 bg-white rounded-xl border border-slate-200 px-4 py-3 outline-none focus:ring-2 focus:ring-brand-500"
        />
        <button type="submit" disabled={sending || !text.trim()} aria-label={t('send')} className="px-5 rounded-xl bg-brand-700 text-white disabled:opacity-60">
          <Send size={20} />
        </button>
      </form>
    </Layout>
  );
}
