'use client';

import { TOGGLE_LABEL } from '../labels';
import { useMano } from './ManoProvider';
import styles from './ManoToggle.module.css';

/**
 * The switch that turns Mano mode on and off. It shows no text. `label` is
 * what screen readers say and what appears when the pointer rests on it.
 */
export function ManoToggle({ className, label }: { className?: string; label?: string }) {
  const { on, toggle } = useMano();
  const text = label ?? TOGGLE_LABEL;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={text}
      title={text}
      className={`${styles.toggle} ${className ?? ''}`}
      onClick={toggle}
    >
      <span className={`${styles.track} ${on ? styles.track_on : ''}`} aria-hidden="true">
        <span className={styles.knob} />
      </span>
    </button>
  );
}
