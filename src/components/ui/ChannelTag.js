import styles from '../../app/page.module.css';

// Fixed, distinguishable hues for dark backgrounds. A channel keeps its colour
// everywhere in the console, so it can be recognised at a glance.
// Colours live in globals.css (--channel-0 … --channel-7).
const HUES = Array.from({ length: 8 }, (_, index) => `var(--channel-${index})`);

export function channelColor(channel) {
  if (!channel || channel.kind === 'studio') return 'var(--text-muted)';
  if (Number.isInteger(channel.color)) return HUES[channel.color % HUES.length];
  const key = String(channel.id || channel.title || '');
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return HUES[hash % HUES.length];
}

/** The channel a video goes to: a coloured dot and its name. */
export default function ChannelTag({ channel, compact = false }) {
  if (!channel) return compact ? null : <span className={styles.channelTagNone}>No upload</span>;
  return <span className={styles.channelTag} style={{ '--channel': channelColor(channel) }} title={channel.kind === 'studio' ? 'Uploads to the channel signed in on the upload machine' : channel.title}>
    <i aria-hidden="true" />{channel.title}
  </span>;
}
