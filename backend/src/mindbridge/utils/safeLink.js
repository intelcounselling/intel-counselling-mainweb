// Links typed by users are shown to other people, so only web addresses are kept (never javascript:)
const safeLink = (url) => (typeof url === 'string' && /^https?:\/\//i.test(url.trim()) ? url.trim() : null);

module.exports = { safeLink };
