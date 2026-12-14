/**
 * Minimal RFC 4180 CSV reader/writer (Phase E pilot import/export).
 * No dependencies. The writer also neutralizes spreadsheet formula
 * injection: a cell starting with =, +, -, @, tab, or CR is prefixed
 * with a single quote so Excel/Sheets never evaluate exported
 * customer-controlled text as a formula.
 */

export interface CsvRecord {
  /** 1-based physical line where the record starts (header is line 1). */
  row: number;
  cells: string[];
}

export class CsvParseError extends Error {
  row: number;
  constructor(row: number, message: string) {
    super(message);
    this.name = "CsvParseError";
    this.row = row;
  }
}

/**
 * Parses CSV text into records. Handles a UTF-8 BOM, CRLF/LF/CR line
 * endings, quoted fields with embedded commas/newlines, and doubled
 * quotes. Blank physical lines are skipped. Throws CsvParseError with
 * the record's starting line on malformed quoting.
 */
export function parseCsv(text: string): CsvRecord[] {
  if (typeof text !== "string") {
    throw new CsvParseError(1, "CSV body must be text");
  }
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = "";
  let inQuotes = false;
  let quotedCell = false;
  let cellStarted = false;
  let line = 1;
  let recordStartLine = 1;
  let recordHasContent = false;

  const endCell = () => {
    cells.push(cell);
    cell = "";
    quotedCell = false;
    cellStarted = false;
  };
  const endRecord = () => {
    endCell();
    // Skip blank lines (a single empty unquoted cell).
    if (recordHasContent || cells.length > 1 || cells[0] !== "") {
      records.push({ row: recordStartLine, cells });
    }
    cells = [];
    recordHasContent = false;
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line += 1;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && !cellStarted) {
      inQuotes = true;
      quotedCell = true;
      cellStarted = true;
      recordHasContent = true;
    } else if (ch === ",") {
      endCell();
      recordHasContent = true;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      endRecord();
      line += 1;
      recordStartLine = line;
    } else {
      if (quotedCell && cellStarted && ch !== " " && ch !== "\t") {
        throw new CsvParseError(
          recordStartLine,
          "Unexpected character after closing quote",
        );
      }
      if (!(quotedCell && (ch === " " || ch === "\t"))) {
        cell += ch;
      }
      cellStarted = true;
      if (ch !== " " && ch !== "\t") recordHasContent = true;
    }
  }
  if (inQuotes) {
    throw new CsvParseError(recordStartLine, "Unterminated quoted field");
  }
  if (cellStarted || cells.length > 0 || recordHasContent) {
    endRecord();
  }
  return records;
}

function escapeCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  // Formula-injection guard for spreadsheet apps (strings only:
  // a numeric -5 is a number, not a formula).
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export type CsvCell = string | number | boolean | null | undefined;

/**
 * One CSV record including its CRLF terminator (Wave 10 streaming
 * export): concatenating csvRow(header) + csvRow(each row) is
 * byte-identical to toCsv(header, rows), so a chunked export can
 * serialize bounded batches without building the whole document.
 */
export function csvRow(cells: readonly CsvCell[]): string {
  return cells.map(escapeCell).join(",") + "\r\n";
}

/** Serializes header + rows to CSV with CRLF line endings. */
export function toCsv(
  header: readonly string[],
  rows: readonly (readonly CsvCell[])[],
): string {
  let out = csvRow(header);
  for (const row of rows) {
    out += csvRow(row);
  }
  return out;
}
