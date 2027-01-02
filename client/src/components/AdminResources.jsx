import { useEffect, useState } from 'react';
import api from '../api';

const PAGE = 50;
const EMPTY = { title: '', description: '', content: '', resource_type: 'article', resource_url: '', category: '', is_published: true };
const TYPES = { article: 'Article', video: 'Video', document: 'Document', link: 'Link' };
const INPUT = 'w-full mt-1 rounded-lg border border-slate-300 px-3 py-2 font-normal outline-none focus:ring-2 focus:ring-purple-500';

const formOf = (resource) => Object.fromEntries(Object.keys(EMPTY).map((key) => [key, resource[key] ?? '']));

export default function AdminResources() {
  const [data, setData] = useState(null);
  const [page, setPage] = useState(0);
  const [editing, setEditing] = useState(null); // null, 'new' or the ID of a resource
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function load() {
    try {
      const res = await api.get('/admin/content/resources', { params: { limit: PAGE, offset: page * PAGE } });
      setData(res.data);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to load resources');
    }
  }

  useEffect(() => { load(); }, [page]); // eslint-disable-line

  async function act(request) {
    setError('');
    setSaving(true);
    try {
      await request();
      await load();
      return true;
    } catch (err) {
      setError(err.response?.data?.error || 'This did not work. Please try again.');
      return false;
    } finally {
      setSaving(false);
    }
  }

  function edit(id, values) {
    setError('');
    setForm(values);
    setEditing(id);
  }

  async function save(e) {
    e.preventDefault();
    const url = '/admin/content/resources';
    if (await act(() => (editing === 'new' ? api.post(url, form) : api.put(`${url}/${editing}`, form)))) setEditing(null);
  }

  const toggle = (resource) => act(() =>
    api.put(`/admin/content/resources/${resource.id}`, { ...formOf(resource), is_published: !resource.is_published }));

  const remove = (resource) => window.confirm(`Delete "${resource.title}" for good?`)
    && act(() => api.delete(`/admin/content/resources/${resource.id}`));

  const field = (key) => ({ value: form[key], onChange: (e) => setForm({ ...form, [key]: e.target.value }), className: INPUT });

  return (
    <div>
      <div className="flex items-center justify-between gap-4 mb-2">
        <h2 className="text-xl font-bold text-slate-900">Resource Management</h2>
        {editing === null && (
          <button onClick={() => edit('new', EMPTY)} className="px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 font-medium">Add resource</button>
        )}
      </div>
      <p className="text-slate-600 mb-6">Published resources appear on the Learn page. Drafts are visible only here.</p>
      {error && <p role="alert" className="text-red-700 mb-4">{error}</p>}

      {editing !== null && (
        <form onSubmit={save} className="bg-white rounded-2xl p-6 shadow-sm border border-slate-200 mb-6 space-y-4 text-sm font-semibold text-slate-700">
          <label className="block">Title<input required maxLength={255} {...field('title')} /></label>
          <div className="grid md:grid-cols-2 gap-4">
            <label className="block">Type
              <select {...field('resource_type')}>{Object.entries(TYPES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
            </label>
            <label className="block">Category (optional)<input maxLength={100} {...field('category')} /></label>
          </div>
          <label className="block">Short description (optional)<input {...field('description')} /></label>
          <label className="block">Link (optional if you add text)<input type="url" placeholder="https://" {...field('resource_url')} /></label>
          <label className="block">Text (optional if you add a link)<textarea rows={6} {...field('content')} /></label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={form.is_published} onChange={(e) => setForm({ ...form, is_published: e.target.checked })} /> Published
          </label>
          <div className="flex gap-2">
            <button disabled={saving} className="px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 disabled:opacity-60">{saving ? 'Saving...' : 'Save'}</button>
            <button type="button" onClick={() => { setError(''); setEditing(null); }} className="px-4 py-2 border border-slate-300 rounded-lg">Cancel</button>
          </div>
        </form>
      )}

      {!data && !error && <p className="text-slate-600">Loading...</p>}
      {data?.resources.length === 0 && (
        <p className="bg-white rounded-2xl p-8 text-center border border-slate-200 text-slate-600">No resources yet. Add the first one.</p>
      )}
      <div className="space-y-4">
        {data?.resources.map((resource) => (
          <article key={resource.id} className="bg-white rounded-2xl p-6 shadow-sm border border-slate-200 md:flex justify-between gap-6">
            <div className="min-w-0">
              <h3 className="font-bold text-slate-900 break-words">{resource.title}</h3>
              <p className="text-xs text-slate-500 mt-1">
                {[TYPES[resource.resource_type] || resource.resource_type, resource.category, resource.is_published ? 'Published' : 'Draft'].filter(Boolean).join(' · ')}
              </p>
              {resource.description && <p className="text-sm text-slate-700 mt-2 break-words">{resource.description}</p>}
            </div>
            <div className="flex gap-2 flex-none items-start mt-4 md:mt-0 text-sm">
              <button disabled={saving} onClick={() => toggle(resource)} className="px-3 py-2 border border-slate-300 rounded-lg">{resource.is_published ? 'Unpublish' : 'Publish'}</button>
              <button onClick={() => { edit(resource.id, formOf(resource)); window.scrollTo({ top: 0 }); }} className="px-3 py-2 border border-slate-300 rounded-lg">Edit</button>
              <button disabled={saving} onClick={() => remove(resource)} className="px-3 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700">Delete</button>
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
