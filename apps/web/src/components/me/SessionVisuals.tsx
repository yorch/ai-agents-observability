import { axisMoney, BarChart, Card, CardEmpty, Cell, HBars, Row, Table } from '@/components/ui';
import { fmtPct, fmtUsdSession } from '@/lib/fmt';
import type { SessionVisualPoint } from '@/lib/sessions-queries';

function tokens(value: number): string {
  return value.toLocaleString();
}

/** Turn 0 is usage without a turn number: one row per model, so the model tells them apart. */
function pointLabel(point: SessionVisualPoint, points: SessionVisualPoint[]): string {
  const name = point.subagent ? 'Subagents' : `T${point.turn}`;
  const same = points.filter((p) => p.subagent === point.subagent && p.turn === point.turn);
  return same.length > 1 && point.model ? `${name} (${point.model})` : name;
}

/**
 * Numeric session observability, deliberately separate from the transcript
 * and judge surfaces. It shows only aggregates already present in telemetry.
 */
export function SessionVisuals({ points: rows }: { points: SessionVisualPoint[] }) {
  if (rows.length === 0) {
    return null;
  }
  const points = rows.map((point) => ({ ...point, label: pointLabel(point, rows) }));

  const modelTotals = new Map<string, number>();
  const modelTokens = new Map<string, number>();
  let cacheRead = 0;
  let input = 0;
  let cumulative = 0;
  for (const point of points) {
    const model = point.model ?? 'Unknown model';
    modelTotals.set(model, (modelTotals.get(model) ?? 0) + point.costUsd);
    modelTokens.set(
      model,
      (modelTokens.get(model) ?? 0) +
        point.inputTokens +
        point.outputTokens +
        point.cacheReadTokens +
        point.cacheCreationTokens,
    );
    cacheRead += point.cacheReadTokens;
    input += point.inputTokens;
    cumulative += point.costUsd;
  }

  // A model row with no cost and no tokens (typically the null-model bucket of
  // hook-only events) carries nothing to compare — drop it rather than list $0.000.
  const models = [...modelTotals.entries()]
    .filter(([label, cost]) => cost > 0 || (modelTokens.get(label) ?? 0) > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([label, value], index) => ({ display: fmtUsdSession(value), index, label, value }));
  const cacheDenom = input + cacheRead;
  const cacheShare = cacheDenom > 0 ? cacheRead / cacheDenom : null;
  const hasTools = points.some((point) => point.toolCalls > 0);
  // Only the endings that occur, so a session without denials has no empty legend entry.
  const toolSeries = [
    {
      className: 'bg-series-1',
      count: (p: SessionVisualPoint) => p.toolCalls - p.toolErrors - p.toolDenies - p.toolUnknown,
      label: 'Successful',
    },
    { className: 'bg-crit', count: (p: SessionVisualPoint) => p.toolErrors, label: 'Errors' },
    { className: 'bg-warn', count: (p: SessionVisualPoint) => p.toolDenies, label: 'Denied' },
    {
      className: 'bg-text-3',
      count: (p: SessionVisualPoint) => p.toolUnknown,
      label: 'Result not reported',
    },
  ].filter((s) => points.some((p) => s.count(p) > 0));
  const hasSubagents = points.some((point) => point.subagentCalls > 0);

  return (
    <section aria-labelledby="session-visuals-title" className="space-y-4">
      <div>
        <h2 id="session-visuals-title" className="font-display text-lg font-semibold text-text">
          Session analysis
        </h2>
        <p className="mt-1 text-sm text-text-2">
          From {points.length.toLocaleString()} per-turn record{points.length === 1 ? '' : 's'} of
          telemetry, so these can differ from the session counters below. More input tokens means a
          fuller context window. Not every agent reports the window's size, so no percentage is
          shown.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="Cost by turn"
          caption="Bars show incremental cost; the table provides the cumulative total."
        >
          <BarChart
            data={points.map((point) => ({ label: point.label, values: [point.costUsd] }))}
            axisFormat={axisMoney}
            format={fmtUsdSession}
            series={['Cost']}
            xTitle="Turn"
            yTitle="Cost (USD)"
          />
          <Table
            columns={[
              { label: 'Turn' },
              { align: 'right', label: 'Cost', mono: true },
              { align: 'right', label: 'Cumulative', mono: true },
            ]}
          >
            {points.map((point) => {
              const before = points
                .slice(0, points.indexOf(point))
                .reduce((sum, item) => sum + item.costUsd, 0);
              return (
                <Row key={point.label}>
                  <Cell>{point.label}</Cell>
                  <Cell num>{fmtUsdSession(point.costUsd)}</Cell>
                  <Cell num>{fmtUsdSession(before + point.costUsd)}</Cell>
                </Row>
              );
            })}
          </Table>
        </Card>

        <Card
          title="Context and cache"
          caption="Cache read share is calculated from input plus cache-read tokens."
        >
          <div className="space-y-4">
            <div>
              <div className="mb-2 flex justify-between text-sm">
                <span className="text-text-2">Cache read share</span>
                <span className="font-mono text-text">
                  {cacheShare == null ? '—' : fmtPct(cacheShare, 1)}
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-surface-2">
                <div
                  className="h-full rounded-r-full bg-series-2"
                  style={{ width: `${(cacheShare ?? 0) * 100}%` }}
                />
              </div>
            </div>
            <Table
              columns={[
                { label: 'Turn' },
                { align: 'right', label: 'Input', mono: true },
                { align: 'right', label: 'Cache read', mono: true },
                { align: 'right', label: 'Cache write', mono: true },
              ]}
            >
              {points.map((point) => (
                <Row key={point.label}>
                  <Cell>{point.label}</Cell>
                  <Cell num>{tokens(point.inputTokens)}</Cell>
                  <Cell num>{tokens(point.cacheReadTokens)}</Cell>
                  <Cell num>{tokens(point.cacheCreationTokens)}</Cell>
                </Row>
              ))}
            </Table>
          </div>
        </Card>

        {hasTools && (
          <Card title="Tool activity" caption="Tool calls by turn and how they ended.">
            <BarChart
              integer
              data={points.map((point) => ({
                label: point.label,
                values: toolSeries.map((s) => s.count(point)),
              }))}
              format={(value) => value.toLocaleString()}
              series={toolSeries.map((s) => s.label)}
              seriesClass={toolSeries.map((s) => s.className)}
              xTitle="Turn"
              yTitle="Tool calls"
            />
          </Card>
        )}

        <Card title="Model mix" caption="Cost share by model in this session.">
          {models.length === 0 ? (
            <CardEmpty>No model usage recorded for this session.</CardEmpty>
          ) : (
            <>
              <HBars rows={models} tinted />
              <Table columns={[{ label: 'Model' }, { align: 'right', label: 'Cost', mono: true }]}>
                {models.map((model) => (
                  <Row key={model.label}>
                    <Cell>{model.label}</Cell>
                    <Cell num>{model.display}</Cell>
                  </Row>
                ))}
              </Table>
            </>
          )}
        </Card>

        {hasSubagents && (
          <Card title="Subagent bursts" caption="Subagent-bearing events by turn.">
            <BarChart
              integer
              data={points.map((point) => ({
                label: point.label,
                values: [point.subagentCalls],
              }))}
              format={(value) => value.toLocaleString()}
              series={['Subagent events']}
              xTitle="Turn"
              yTitle="Subagent events"
            />
          </Card>
        )}
      </div>
      <p className="text-xs text-text-3">
        Total observed cost: {fmtUsdSession(cumulative)}. A token count the agent did not report is
        shown as 0.
      </p>
    </section>
  );
}
