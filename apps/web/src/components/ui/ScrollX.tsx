'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';

/**
 * A box that scrolls sideways when its content is too wide. While it overflows
 * it is a named tab stop, so the arrow keys can scroll it (WCAG 2.1.1); a table
 * that fits adds no stop to the page.
 */
export function ScrollX({ children, label }: { children: ReactNode; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);

  useEffect(() => {
    const box = ref.current;
    if (!box) {
      return;
    }
    const measure = () => setOverflows(box.scrollWidth > box.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    if (box.firstElementChild) {
      observer.observe(box.firstElementChild);
    }
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className="scroll-cue-x overflow-x-auto focus-visible:outline-2 focus-visible:outline-accent"
      {...(overflows
        ? { 'aria-label': `${label}, scrolls sideways`, role: 'region', tabIndex: 0 }
        : {})}
    >
      {children}
    </div>
  );
}
