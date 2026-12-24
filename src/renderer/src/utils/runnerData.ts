import { parse } from 'csv-parse/browser/esm/sync';

/** Parses a Collection Runner data file: a JSON array of objects, or CSV with a header row. */
export function parseRunnerData(fileName: string, raw: string): Record<string, unknown>[] {
  const isJson = /\.json$/i.test(fileName) || /^\s*[[{]/.test(raw);
  let rows: unknown;
  try {
    rows = isJson
      ? JSON.parse(raw)
      : parse(raw, { columns: true, bom: true, skip_empty_lines: true, trim: true, relax_column_count: true });
  } catch (err) {
    throw new Error(`Could not read ${fileName}: ${(err as Error).message}`);
  }
  if (!Array.isArray(rows) || rows.length === 0 || rows.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) {
    throw new Error('The data file must be a CSV with a header row, or a JSON array of objects.');
  }
  return rows as Record<string, unknown>[];
}
