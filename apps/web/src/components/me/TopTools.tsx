import { HeldRows } from '@/components/team-org/HiddenGroups';
import { Card, CardEmpty, HBars } from '@/components/ui';
import type { Held } from '@/lib/small-groups';
import { toolLabel } from '@/lib/tool-category-labels';

type ToolEntry = { callCount: number; toolName: string };

export function TopTools({
  title = 'Top tools',
  tools,
}: {
  title?: string;
  tools: Held<ToolEntry>;
}) {
  return (
    <Card title={title} caption="Tool calls in this period." contentClassName="space-y-3">
      <HeldRows
        empty={<CardEmpty>No tool calls in this period.</CardEmpty>}
        noun="tool"
        rows={tools}
      >
        {(shown) => (
          <HBars
            rows={shown.map((tool) => ({
              display: tool.callCount.toLocaleString(),
              label: toolLabel(tool.toolName),
              value: tool.callCount,
            }))}
          />
        )}
      </HeldRows>
    </Card>
  );
}
