import { useState } from 'react';
import api from '../api';

const MAX_FILE_BYTES = 10 * 1024 * 1024;

// Quick check before sending. The backend checks the file again, including its contents.
function fileProblem(file) {
  if (!file) return 'Please choose a file.';
  if (!/\.(pdf|jpe?g|png)$/i.test(file.name)) return 'Please choose a PDF, JPG, JPEG or PNG file.';
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_FILE_BYTES) return 'The file is too large. The limit is 10 MB.';
  return '';
}

export function formatFileSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

// File picker and submit button for one document type.
export function DocumentUpload({ documentType, label, buttonText = 'Submit', onUploaded }) {
  const [file, setFile] = useState(null);
  const [inputKey, setInputKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const inputId = `document-file-${label.toLowerCase().replace(/\W+/g, '-')}`;

  async function handleSubmit(event) {
    event.preventDefault();
    const problem = fileProblem(file);
    setError(problem);
    if (problem) return;

    setSaving(true);
    try {
      const form = new FormData();
      form.append('document_type', documentType);
      form.append('file', file);
      await api.post('/verification/upload', form);
      setFile(null);
      setInputKey((key) => key + 1);
      await onUploaded();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to upload the document. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit}>
      <label htmlFor={inputId} className="block text-sm font-medium text-slate-700 mb-1">{label}</label>
      <div className="flex flex-wrap gap-2">
        <input
          key={inputKey}
          id={inputId}
          type="file"
          accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
          onChange={(e) => {
            const chosen = e.target.files[0] || null;
            setFile(chosen);
            setError(chosen ? fileProblem(chosen) : '');
          }}
          aria-describedby={`${inputId}-help`}
          className="flex-1 min-w-[12rem] rounded-lg border border-slate-300 px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500 outline-none"
        />
        <button
          type="submit"
          disabled={saving || !file}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg transition disabled:opacity-50"
        >
          {saving ? 'Uploading...' : buttonText}
        </button>
      </div>
      <p id={`${inputId}-help`} className="text-xs text-slate-600 mt-1">
        PDF, JPG, JPEG or PNG, up to 10 MB. Only you and authorized Asha admins can open it.
      </p>
      {error && <p role="alert" className="text-sm text-red-700 mt-2">{error}</p>}
    </form>
  );
}

// View and Download buttons. A short-lived link is requested on each click and
// is not kept.
export function DocumentActions({ doc, linkPath }) {
  const [error, setError] = useState('');

  async function open(download) {
    setError('');
    // Opened before the request so that the browser does not block it as a popup.
    const tab = window.open('', '_blank');
    try {
      const { data } = await api.get(linkPath, { params: download ? { download: 1 } : {} });
      if (!tab) {
        setError('Please allow pop-ups for this site to open documents.');
        return;
      }
      tab.opener = null;
      tab.location.replace(data.url);
    } catch (err) {
      tab?.close();
      setError(err.response?.data?.error || 'The document could not be opened.');
    }
  }

  const name = doc.original_filename || doc.document_type;
  return (
    <div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => open(false)}
          aria-label={`${doc.is_external ? 'Open external link for' : 'View'} ${name}`}
          className="px-3 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition"
        >
          {doc.is_external ? 'Open Link' : 'View'}
        </button>
        {!doc.is_external && (
          <button
            type="button"
            onClick={() => open(true)}
            aria-label={`Download ${name}`}
            className="px-3 py-2 text-sm border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-100 transition"
          >
            Download
          </button>
        )}
      </div>
      {error && <p role="alert" className="text-sm text-red-700 mt-2">{error}</p>}
    </div>
  );
}

// File name and size, or a note that the document is an older external link.
export function DocumentFileInfo({ doc }) {
  return (
    <p className="text-sm text-slate-600 break-all">
      {doc.is_external
        ? 'External link, not stored by Asha'
        : `${doc.original_filename} (${formatFileSize(doc.size_bytes)})`}
    </p>
  );
}
