// SQL condition: qualification q existed when therapist_profiles tp was last approved.
// Anything added later is hidden from parents until an administrator approves again.
// Approvals by the first version did not record when they happened.
const IS_REVIEWED = '(q.created_at <= COALESCE(tp.verified_at, tp.created_at))';

module.exports = { IS_REVIEWED };
