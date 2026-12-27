import { DocumentUpload } from './VerificationDocuments';

const DOCUMENT_LABELS = {
  license: 'License',
  certificate: 'Certificate',
  degree: 'Degree',
  registration: 'Registration',
  other: 'Other document'
};

export const documentLabel = (type) => DOCUMENT_LABELS[type] || type;

// Label for a therapist whose status is pending_documents.
export const documentRequestLabel = (request) =>
  request?.all_submitted ? 'Awaiting Admin Review' : 'Documents Required';

// Short notice shown above every tab of the therapist dashboard.
export function DocumentRequestNotice({ status, onOpen }) {
  if (status?.profile_status?.verification_status !== 'pending_documents') return null;

  const request = status.document_request;
  const missing = request?.documents.filter((doc) => !doc.submitted) || [];
  const done = Boolean(request?.all_submitted);

  return (
    <div
      role="status"
      className={`mb-8 rounded-2xl border-2 p-5 flex flex-wrap items-center justify-between gap-4 ${
        done ? 'bg-blue-50 border-blue-300' : 'bg-orange-50 border-orange-300'
      }`}
    >
      <div>
        <h2 className="font-bold text-slate-900">{documentRequestLabel(request)}</h2>
        <p className="text-sm text-slate-700 mt-1">
          {done
            ? 'You have submitted all requested documents. An admin will review them.'
            : missing.length > 0
            ? `Please submit: ${missing.map((doc) => documentLabel(doc.document_type)).join(', ')}.`
            : 'The admin needs more documents before you can be verified.'}
        </p>
      </div>
      {onOpen && (
        <button
          onClick={onOpen}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded-lg transition"
        >
          {done ? 'View Request' : 'Submit Documents'}
        </button>
      )}
    </div>
  );
}

// Full request: the admin's message and a form for each requested document.
export function DocumentRequestPanel({ request, onSubmitted }) {
  const submittedCount = request.documents.filter((doc) => doc.submitted).length;

  return (
    <section className="bg-white rounded-2xl p-6 shadow-sm border border-slate-200 mb-8">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
        <h3 className="font-bold text-slate-900">Requested Documents</h3>
        <p className="text-sm text-slate-600">
          {submittedCount} of {request.documents.length} submitted · Requested{' '}
          {new Date(request.requested_at).toLocaleDateString()}
        </p>
      </div>

      {request.message && (
        <div className="mb-4 bg-slate-50 border border-slate-200 rounded-lg p-4">
          <p className="text-sm font-semibold text-slate-700">Message from the admin</p>
          <p className="text-sm text-slate-700 mt-1 whitespace-pre-wrap break-words">{request.message}</p>
        </div>
      )}

      {request.all_submitted && (
        <div role="status" className="mb-4 bg-green-50 border border-green-300 rounded-lg p-4">
          <p className="font-semibold text-green-900">All requested documents have been submitted</p>
          <p className="text-sm text-green-800 mt-1">
            They are awaiting admin review. You don't need to do anything else for now.
          </p>
        </div>
      )}

      <ul className="divide-y divide-slate-200">
        {request.documents.map((doc) => (
          <RequestedDocument key={doc.document_type} doc={doc} onSubmitted={onSubmitted} />
        ))}
      </ul>
    </section>
  );
}

function RequestedDocument({ doc, onSubmitted }) {
  const label = documentLabel(doc.document_type);

  return (
    <li className="py-4">
      <div className="flex items-center justify-between gap-4">
        <p className="font-semibold text-slate-900">{label}</p>
        <span
          className={`px-3 py-1 rounded-full text-xs font-semibold ${
            doc.submitted ? 'bg-green-100 text-green-800' : 'bg-orange-100 text-orange-800'
          }`}
        >
          {doc.submitted ? 'Submitted' : 'Not submitted'}
        </span>
      </div>

      {doc.submitted ? (
        <p className="text-sm text-slate-600 mt-1">
          Sent {new Date(doc.submitted_at).toLocaleDateString()}. Awaiting admin review.
        </p>
      ) : (
        <div className="mt-3">
          <DocumentUpload
            documentType={doc.document_type}
            label={`File for: ${label}`}
            onUploaded={onSubmitted}
          />
        </div>
      )}
    </li>
  );
}
