import { useEffect, useState } from 'react';
import { ExternalLink, LibraryBig } from 'lucide-react';
import { useLang } from '../context/LangContext';
import api from '../api';

// Learning resources published by the administrators.
export default function ResourceList() {
  const { t } = useLang();
  const [resources, setResources] = useState([]);

  useEffect(() => {
    api.get('/resources').then(({ data }) => setResources(data.resources)).catch(() => {});
  }, []);

  if (!resources.length) return null;
  return (
    <section className="mt-6">
      <h2 className="flex items-center gap-3 text-xl font-bold text-slate-900 mb-4">
        <LibraryBig className="text-brand-600" size={24} /> {t('resources_title')}
      </h2>
      <div className="space-y-3">
        {resources.map((item) => (
          <article key={item.id} className="bg-white rounded-2xl p-5 border border-slate-200 shadow-card break-words">
            <h3 className="font-bold text-slate-900">{item.title}</h3>
            {item.category && <p className="text-xs text-slate-500 mt-1">{item.category}</p>}
            {item.description && <p className="text-sm text-slate-700 mt-2">{item.description}</p>}
            {item.content && (
              <details className="mt-3 text-sm">
                <summary className="cursor-pointer font-semibold text-brand-600">{t('read_more')}</summary>
                <p className="mt-2 text-slate-700 whitespace-pre-wrap">{item.content}</p>
              </details>
            )}
            {item.resource_url && (
              <a href={item.resource_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 mt-3 text-sm font-semibold text-brand-600 hover:underline">
                <ExternalLink size={16} /> {t('open_link')}
              </a>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
