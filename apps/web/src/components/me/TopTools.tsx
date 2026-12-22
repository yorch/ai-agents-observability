import { Card, CardEmpty, HBars } from '@/components/ui';
import { toolLabel } from '@/lib/tool-category-labels';

type ToolEntry = { callCount: number; toolName: string };

export function TopTools({ title = 'Top tools', tools }: { title?: string; tools: ToolEntry[] }) {
  return (
    <Card title={title} caption="Tool calls in this period.">
      {tools.length === 0 && <CardEmpty>No tool calls in this period.</CardEmpty>}
      <HBars
        rows={tools.map((tool) => ({
          display: tool.callCount.toLocaleString(),
          label: toolLabel(tool.toolName),
          value: tool.callCount,
        }))}
      />
    </Card>
  );
}
