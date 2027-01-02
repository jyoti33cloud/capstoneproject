import { useEffect, useState } from 'react';
import api from '../api';

const PAGE = 20;
const REASONS = {
  spam: 'Spam or advertising', abuse: 'Abusive or hurtful', misinformation: 'Wrong or dangerous advice',
  privacy: 'Shares private information', other: 'Other'
};

export default function AdminModeration() {
  const [view, setView] = useState('reported');
  const [page, setPage] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let current = true;
    setData(null);
    api.get('/admin/content/posts', { params: { view, limit: PAGE, offset: page * PAGE } })
      .then((res) => { if (current) setData(res.data); })
      .catch((err) => { if (current) setError(err.response?.data?.error || 'Failed to load posts'); });
    return () => { current = false; };
  }, [view, page, version]);

  async function act(request) {
    setError('');
    try {
      await request();
    } catch (err) {
      setError(err.response?.data?.error || 'This did not work. Please try again.');
    }
    setVersion((n) => n + 1);
  }

  const keep = (post) => act(() => api.put(`/admin/content/posts/${post.id}/keep`, { report_ids: post.reports.map((r) => r.id) }));

  function remove(post) {
    const reason = window.prompt(`Delete "${post.title || 'this post'}" and its replies for good? Enter the reason:`);
    if (reason?.trim()) act(() => api.delete(`/admin/content/posts/${post.id}`, { data: { reason } }));
  }

  return (
    <div>
      <h2 className="text-xl font-bold text-slate-900 mb-2">Content Moderation</h2>
      <p className="text-slate-600 mb-6">Community posts that users have reported. Keep closes the reports; Delete removes the post.</p>

      <div className="flex gap-2 mb-6">
        {[['reported', 'Reported'], ['all', 'All posts']].map(([id, label]) => (
          <button
            key={id}
            aria-pressed={view === id}
            onClick={() => { setError(''); setView(id); setPage(0); }}
            className={`px-4 py-2 rounded-lg text-sm font-medium border ${view === id ? 'bg-purple-600 border-purple-600 text-white' : 'bg-white border-slate-300 text-slate-700'}`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && <p role="alert" className="text-red-700 mb-4">{error}</p>}
      {!data && !error && <p className="text-slate-600">Loading...</p>}
      {data?.posts.length === 0 && (
        <p className="bg-white rounded-2xl p-8 text-center border border-slate-200 text-slate-600">
          {view === 'reported' ? 'No reported posts. Nothing needs your attention.' : 'No posts'}
        </p>
      )}

      <div className="space-y-4">
        {data?.posts.map((post) => (
          <article key={post.id} className="bg-white rounded-2xl p-6 shadow-sm border border-slate-200">
            <h3 className="font-bold text-slate-900 break-words">{post.title || 'Untitled'}</h3>
            <p className="text-xs text-slate-500 mt-1">
              {post.author_name} · {new Date(post.created_at).toLocaleString()} · {post.category}
            </p>
            <p className="text-sm text-slate-700 mt-3 whitespace-pre-wrap break-words">{post.body}</p>
            {post.reports.length > 0 && (
              <ul className="mt-4 p-3 bg-orange-50 border border-orange-200 rounded-lg text-sm text-orange-900 space-y-1">
                {post.reports.map((report) => (
                  <li key={report.id} className="break-words">
                    <strong>{REASONS[report.reason] || report.reason}</strong> (reported by {report.reporter_name})
                    {report.description && `: ${report.description}`}
                  </li>
                ))}
              </ul>
            )}
            <div className="flex gap-2 mt-4">
              {(post.reports.length > 0 || post.flagged) && (
                <button onClick={() => keep(post)} className="px-4 py-2 bg-green-700 text-white text-sm rounded-lg hover:bg-green-800">Keep</button>
              )}
              <button onClick={() => remove(post)} className="px-4 py-2 bg-red-600 text-white text-sm rounded-lg hover:bg-red-700">Delete</button>
            </div>
          </article>
        ))}
      </div>

      {(page > 0 || data?.has_more) && (
        <div className="flex gap-2 mt-6">
          <button disabled={page === 0} onClick={() => setPage(page - 1)} className="px-4 py-2 rounded-lg border border-slate-300 bg-white disabled:opacity-50">Previous</button>
          <button disabled={!data?.has_more} onClick={() => setPage(page + 1)} className="px-4 py-2 rounded-lg border border-slate-300 bg-white disabled:opacity-50">Next</button>
        </div>
      )}
    </div>
  );
}
