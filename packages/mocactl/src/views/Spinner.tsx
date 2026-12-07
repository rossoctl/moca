import { Text } from 'ink';
import { useEffect, useState } from 'react';
import { useTheme } from '../theme/context.js';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** How long each spinner frame shows. */
export const SPINNER_FRAME_MS = 80;

export function Spinner({ label }: { label?: string }) {
  const theme = useTheme();
  const [i, setI] = useState(0);
  useEffect(() => {
    if (theme.reducedMotion) return;
    const t = setInterval(() => setI((n) => (n + 1) % FRAMES.length), SPINNER_FRAME_MS);
    return () => clearInterval(t);
  }, [theme.reducedMotion]);
  const glyph = theme.reducedMotion ? '…' : FRAMES[i];
  return (
    <Text color={theme.tokens.accent}>
      {glyph}
      {label ? ` ${label}` : ''}
    </Text>
  );
}
