'use client';

import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import styles from '../../app/page.module.css';

/**
 * A panel that opens and closes. The closed row still says what is inside:
 * a title, one line on what the section is for, and `summary` — the single
 * fact worth seeing without opening it ("6 uploads left today", "1 needs you").
 *
 * `id` remembers the open/closed choice per browser. `attention` forces it open
 * and marks it, for sections that need a decision now.
 */
export default function Section({ id = '', title, description = '', summary = null, tone = '', defaultOpen = false, attention = false, actions = null, children }) {
  const key = id ? `videops.section.${id}` : '';
  const [open, setOpen] = useState(defaultOpen || attention);
  useEffect(() => {
    if (!key || attention) return;
    try { const saved = window.localStorage.getItem(key); if (saved !== null) setOpen(saved === '1'); } catch { /* storage unavailable */ }
  }, [key, attention]);
  useEffect(() => { if (attention) setOpen(true); }, [attention]);
  function toggle(event) {
    const next = event.currentTarget.open;
    setOpen(next);
    if (key) try { window.localStorage.setItem(key, next ? '1' : '0'); } catch { /* storage unavailable */ }
  }
  return <details className={`${styles.section} ${attention ? styles.sectionAttention : ''}`} open={open} onToggle={toggle}>
    <summary className={styles.sectionSummary}>
      <ChevronRight size={15} className={styles.sectionChevron} aria-hidden="true" />
      <span className={styles.sectionHeading}>
        <strong>{title}</strong>
        {description ? <small>{description}</small> : null}
      </span>
      {summary !== null && summary !== '' ? <span className={`${styles.sectionMeta} ${tone ? styles[`sectionMeta_${tone}`] : ''}`}>{summary}</span> : null}
    </summary>
    <div className={styles.sectionBody}>
      {actions ? <div className={styles.sectionActions}>{actions}</div> : null}
      {children}
    </div>
  </details>;
}
