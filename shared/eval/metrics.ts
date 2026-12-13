export interface LabelScore {
  label: string;
  support: number;
  predicted: number;
  hits: number;
  precision: number;
  recall: number;
}

export interface MetricReport {
  accuracy: number;
  labels: LabelScore[];
}

/** Per-label precision and recall. A label with no gold rows has recall 1 when it was never predicted. */
export function precisionRecall(rows: { gold: string; predicted: string }[]): MetricReport {
  const labels = [...new Set(rows.flatMap((row) => [row.gold, row.predicted]))].sort();
  const scores = labels.map((label) => {
    const support = rows.filter((row) => row.gold === label).length;
    const predicted = rows.filter((row) => row.predicted === label).length;
    const hits = rows.filter((row) => row.gold === label && row.predicted === label).length;
    return {
      label,
      support,
      predicted,
      hits,
      precision: predicted === 0 ? 1 : hits / predicted,
      recall: support === 0 ? 1 : hits / support,
    };
  });
  const hits = rows.filter((row) => row.gold === row.predicted).length;
  return { accuracy: rows.length === 0 ? 1 : hits / rows.length, labels: scores };
}

/** Fraction of rows whose two runs agree. Deterministic checks should be 1. */
export function agreement(first: string[], second: string[]): number {
  if (first.length === 0 || first.length !== second.length) return 0;
  const same = first.filter((label, index) => label === second[index]).length;
  return same / first.length;
}
