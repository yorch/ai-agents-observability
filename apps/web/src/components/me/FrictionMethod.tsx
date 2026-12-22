import { FRICTION_BAND_HIGH, FRICTION_BAND_LOW } from '@ai-agents-observability/schemas';
import { Method } from '@/components/ui';
import { FRICTION_VERSION } from '@/lib/effectiveness';

/** What a friction score is made of, and what to do about a high one. */
export function FrictionMethod({ children }: { children?: React.ReactNode }) {
  return (
    <Method className="mt-3">
      <p>
        Each session gets a score from 0 (smooth) to 1 (stuck), from four things: refused tool
        calls, failed tool calls, interrupts, and sessions abandoned within a minute. Below{' '}
        {FRICTION_BAND_LOW} is low, above {FRICTION_BAND_HIGH} is high. This is version{' '}
        {FRICTION_VERSION} of the formula.
      </p>
      <p>
        If it is high, open a few of the sessions and look for the same command failing or being
        refused again and again.
      </p>
      {children}
    </Method>
  );
}
