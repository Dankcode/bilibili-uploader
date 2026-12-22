const STEP_NAMES = {
  'source:bilibili': 'Download from Bilibili', 'source:douyin': 'Download from Douyin', 'source:localFile': 'Read local file', 'source:library': 'Load from library',
  'processor:videoEditor': 'Edit video', 'processor:metadata': 'Write metadata', 'uploader:youtube': 'Upload to YouTube', 'review:metadata': 'Review metadata',
};

export const stepName = (step) => STEP_NAMES[step] || String(step || '').split(':').pop() || 'Starting';

export function shortTime(value) {
  const date = new Date(value);
  return value && !Number.isNaN(date.getTime()) ? date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
}

/** How this account's videos reach YouTube, in one line. */
export function routeText(account) {
  const routes = [];
  if (account.api) routes.push('API');
  if (account.studio) routes.push(account.studioActive ? 'Studio browser, in use' : 'Studio browser');
  return routes.join(' + ');
}
