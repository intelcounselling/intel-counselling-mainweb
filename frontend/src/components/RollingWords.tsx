import React, { useEffect, useState } from 'react';

interface RollingWordsProps {
  words: string[];
  /** Time each word stays before the next one rolls in. */
  interval?: number;
  className?: string;
  /** a hand-drawn gold underline under the word */
  underline?: boolean;
}

// A word that rolls through a list like a reel: every letter of the current word rolls
// up and out of a clipped window while the next word's letters roll up into it from
// below. The window hides everything outside it, so the words never overlap, and the
// widest word sets the width so the heading never jumps. Screen readers get the whole
// list as plain text; reduced-motion users get the first word, still.
const RollingWords: React.FC<RollingWordsProps> = ({ words, interval = 2800, className = '', underline = false }) => {
  const [index, setIndex] = useState(0);
  const [previous, setPrevious] = useState<number | null>(null);
  const [started, setStarted] = useState(false);
  const [still, setStill] = useState(false);

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setStill(true);
      return;
    }
    // first word rolls in once the heading has mounted
    const start = setTimeout(() => setStarted(true), 60);
    const timer = setInterval(() => {
      setIndex((i) => {
        setPrevious(i);
        return (i + 1) % words.length;
      });
    }, interval);
    return () => {
      clearTimeout(start);
      clearInterval(timer);
    };
  }, [words.length, interval]);

  return (
    <>
      <span className="relative inline-block align-top" aria-hidden="true">
        {/* the window: a little extra room at the bottom keeps descenders (g, y, j) from being cut */}
        <span
          className={`rw-cell inline-grid overflow-hidden align-top ${className}`}
          style={{ paddingBottom: '0.2em', marginBottom: '-0.2em' }}
        >
          {words.map((word, w) => {
            const state = still ? (w === 0 ? 'static' : 'wait') : w === index && started ? 'in' : w === previous ? 'out' : 'wait';
            return (
              <span key={word} className="col-start-1 row-start-1 whitespace-nowrap">
                {[...word].map((ch, i) => (
                  <span
                    key={i}
                    className={`rw-letter inline-block rw-${state}`}
                    style={{ transitionDelay: state === 'in' || state === 'out' ? `${i * 35}ms` : undefined }}
                  >
                    {ch}
                  </span>
                ))}
              </span>
            );
          })}
        </span>
        {underline && (
          <svg className="absolute left-0 -bottom-1 w-full h-2.5 text-terracotta pointer-events-none" viewBox="0 0 200 12" preserveAspectRatio="none" aria-hidden="true">
            <path d="M2,8 C30,0 60,12 100,6 C140,0 170,11 198,5" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" fill="none" />
          </svg>
        )}
      </span>
      <span className="sr-only">{words.join(', ')}</span>
    </>
  );
};

export default RollingWords;
